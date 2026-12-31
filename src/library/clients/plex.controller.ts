import {
	MediaPart,
	NotFoundError,
	PlexServer,
	Show,
	ShowSection,
} from '@ctrl/plex'
import { Logger } from 'ez-ts-logger'
import { readFileSync, writeFileSync } from 'fs'
import path from 'path'
import WebSocket from 'ws'
import environment from '../../environment.js'
import { EpisodeMetadata } from '../../metadata/metadata.model.js'
import { Context } from '../../util/context.js'
import resolvePosterPath from '../../util/resolve-poster-path.js'
import sanitizeWindowsFileName from '../../util/sanitize-windows-filename.js'
import { LibraryController } from '../library.controller.js'
import {
	ILibraryController,
	LibraryClient,
	TargetLibraryFile,
} from '../library.model.js'

export class PlexController implements ILibraryController {
	libraryClient: LibraryClient = 'plex'

	private server: PlexServer
	private ws: WebSocket

	private section: ShowSection
	private show: Show

	constructor(config: { baseUrl: string; token: string }) {
		if (!config.baseUrl || !config.token) {
			throw new Error(`Plex misconfigured`)
		}
		this.server = new PlexServer(config.baseUrl, config.token)
		this.prepareWebSocket(config)
	}

	prepareWebSocket(config: { baseUrl: string; token: string }) {
		this.ws = new WebSocket(
			`${config.baseUrl.replace('http://', 'ws://').replace('https://', 'wss://')}/:/websockets/notifications?X-Plex-Token=${config.token}`,
		)
		this.ws.on('open', () => {
			Logger.debug('Connected to Plex Live Event Stream')
		})
		this.ws.on('error', error => {
			Logger.error('Websocket error')
			Logger.error(error)
		})

		this.ws.on('close', (code, reason) => {
			Logger.warn(
				`Plex WebSocket closed (Code: ${code}). Reconnecting in 5 seconds...`,
			)
			this.ws = null
			setTimeout(() => {
				this.prepareWebSocket(config)
			}, 5000)
		})
	}

	async init() {
		Logger.info(`Searching for Plex Library...`)

		this.section = await (
			await this.server.library()
		).section<ShowSection>(environment.PLEX_LIBRARY_NAME)

		Logger.info(`Found Plex Library '${this.section.title}'...`)

		await this.fetchShow()
	}

	async getLibraryFolder() {
		return await this.section.locations.map(loc => loc.path)[0]
	}

	async getExistingLibraryEpisodeFile(
		episode: EpisodeMetadata,
		pathAccordingToMediaServer?: boolean,
	): Promise<string> {
		if (!this.show) await this.fetchShow()
		if (!this.show) {
			Logger.debug(
				`Show '${environment.LIBRARY_SERIES_NAME}' does not exist on Plex yet...`,
			)
			return null
		}

		let _episode
		try {
			_episode = await this.show.episode({
				season: episode.arc,
				episode: episode.episode,
			})
		} catch (e) {
			if (e instanceof NotFoundError) {
				Logger.debug(
					`Episode ${episode.arc}-${String(episode.episode).padStart(2, '0')} does not exists on Plex...`,
				)
				return null
			} else Logger.errorAndThrow(e)
		}

		if (_episode.media.length > 1) {
			Logger.error(
				`Episode ${episode.arc}-${String(episode.episode).padStart(2, '0')} has multiple files in Plex, you should probably manually scan the library, delete the trash then relaunch...`,
			)
			//TODO handle automatic resolution perhaps
			throw new Error(
				`Multiple files on plex for Episode ${episode.arc}-${String(episode.episode).padStart(2, '0')}`,
			)
		}
		if (_episode.media.length < 1 || _episode.media[0].parts.length < 1) {
			Logger.info(
				`Episode ${episode.arc}-${String(episode.episode).padStart(2, '0')} exists on plex with no file...`,
			)
			return null
		}

		let part: MediaPart = _episode.media[0].parts[0]

		if (!pathAccordingToMediaServer)
			return path.resolve(
				part.file.replace(
					environment.MOUNT_LIBRARY_MEDIA_SERVER,
					environment.MOUNT_LIBRARY_ONEPACERR,
				),
			)
		else return part.file
	}

	async getTargetLibraryEpisodeFile(
		episode: EpisodeMetadata,
	): Promise<TargetLibraryFile> {
		let plexLibraryPath = await Context.library.getLibraryFolder()
		let plexSeparator = plexLibraryPath.includes('/') ? '/' : '\\'

		let targetPlexFileName = LibraryController.resolveEpisodeTargetFileName(
			episode.arc,
			episode.episode,
			episode.title,
		)
		let targetPlexPath = `${plexLibraryPath}${plexSeparator}${environment.LIBRARY_SERIES_FOLDER_NAME}${plexSeparator}Season ${String(episode.arc).padStart(2, '0')}${plexSeparator}`

		return {
			path: targetPlexPath,
			filename: sanitizeWindowsFileName(targetPlexFileName),
		}
	}

	async scanLibrary(folder: string, arc: number) {
		Logger.debug(`Refreshing Library`)

		let plexmatch = `show: ${environment.LIBRARY_SERIES_NAME}`
		writeFileSync(
			`${path.resolve(`${folder.replace(environment.MOUNT_LIBRARY_MEDIA_SERVER, environment.MOUNT_LIBRARY_ONEPACERR)}${path.sep}..`)}${path.sep}.plexmatch`,
			plexmatch,
		)

		try {
			await new Promise<void>(async (resolve, reject) => {
				const timeout = 10000
				let timeoutHandler
				let callback = async data => {
					let event = JSON.parse(data).NotificationContainer
					if (event.type == 'activity') {
						let notification = event.ActivityNotification[0]
						let activity = notification.Activity
						if (
							activity.title.startsWith('Scanning') &&
							activity.subtitle ==
								`${environment.LIBRARY_SERIES_FOLDER_NAME} - Season ${String(arc).padStart(2, '0')}` &&
							activity.progress >= 100
						) {
							Logger.debug(`Plex notified folder update`)
							if (!this.show) await this.fetchShow()
							if (timeoutHandler) clearTimeout(timeoutHandler)
							this.ws.off('message', callback)
							resolve()
						}
					}
				}
				this.ws.on('message', callback)

				timeoutHandler = setTimeout(() => {
					Logger.warn(
						`Plex didn't notify folder update before timeout expired...`,
					)
					reject(new PlexSocketNoResponseError())
				}, timeout)
				await this.section.update({ path: folder })
			})
		} catch (e) {
			if (e instanceof PlexSocketNoResponseError) {
				Logger.warn(
					`Assuming Plex is just being Plex and that the library got scanned by now`,
				)
			} else {
				throw e
			}
		}
	}

	async updateEpisodeMetadata(episode: EpisodeMetadata) {
		Logger.debug(
			`Episode ${episode.arc}-${String(episode.episode).padStart(2, '0')} - Updating Metadata`,
		)

		const attempt = async (attemptsLeft: number) => {
			try {
				Logger.debug(`Metadata update attempt`)
				if (!this.show) await this.fetchShow()
				let _episode = await this.show.episode({
					season: episode.arc,
					episode: episode.episode,
				})

				if (episode.title) {
					if (episode.mangaChapters)
						await _episode.editTitle(
							`[${episode.mangaChapters}] ${episode.title}`,
						)
					else await _episode.editTitle(episode.title)
				}
				await _episode.editSortTitle(`${episode.episode}`)
				if (episode.description) await _episode.editSummary(episode.description)
				if (episode.released)
					await _episode.editOriginallyAvailableAt(
						episode.released.split('T')[0],
					)
				return true
			} catch (e) {
				if (attemptsLeft > 1) {
					Logger.debug(
						`Metadata update attempt failed, this could just be due to how plex reports being done scanning (it sucks). Attempting ${attemptsLeft} more times...`,
					)
					return false
				} else {
					Logger.error(e)
					throw e
				}
			}
		}

		let attemptsLeft = 5
		while (attemptsLeft-- > 0) {
			if (await attempt(attemptsLeft)) attemptsLeft = 0
			await new Promise<void>(resolve => {
				setTimeout(() => {
					resolve()
				}, 3000)
			})
		}
	}

	async updateSeasonMetadata(arc: number) {
		Logger.debug(`Updating Season ${arc} Metadata in Plex...`)
		let _arc = await Context.metadata.getArc(arc)

		let season = await this.show.season(arc)

		//Bypasses a bug in @ctrl/plex
		Object.defineProperty(season, 'librarySectionID', {
			value: this.section.key,
			writable: true,
			configurable: true,
		})

		if (arc > 0) {
			const _arc = Context.metadata.getArc(arc)
			if (_arc.mangaChapters)
				await season.editTitle(`[${_arc.mangaChapters}] ${_arc.title}`)
			else await season.editTitle(`${arc}. ${_arc.title}`)
			await season.editSummary(`[${_arc.saga} Saga]\n${_arc.description}`)
		} else {
			await season.editTitle(`${_arc.title}`)
			await season.editSummary(_arc.description)
		}

		await season.editSortTitle(`${arc}`)

		const meta = Context.metadata.getShow()
		await season.editContentRating(meta.mpaa ? meta.mpaa : meta.customRating)

		if (!environment.PIPELINE_SKIP_POSTERS) {
			Logger.debug(`Updating Season ${arc} poster in Plex...`)
			await season.uploadPoster({
				file: readFileSync(resolvePosterPath({ arc })),
			})
		}
		Logger.debug(
			`Metadata${!environment.PIPELINE_SKIP_POSTERS ? ' and posters' : ''} for Season ${arc} updated...`,
		)
	}

	async updateShowMetadata() {
		Logger.debug(`Updating Show Metadata in Plex...`)
		let show = await Context.metadata.getShow()

		await this.show.editTitle(environment.LIBRARY_SERIES_NAME)
		await this.show.editSummary(show.description)

		if (!environment.PIPELINE_SKIP_POSTERS) {
			Logger.debug(`Updating Show poster in Plex...`)
			await this.show.uploadPoster({
				file: readFileSync(resolvePosterPath()),
			})
		}

		Logger.debug(
			`Metadata${!environment.PIPELINE_SKIP_POSTERS ? ' and posters' : ''} for Show updated...`,
		)
	}

	private async fetchShow() {
		Logger.info(`Searching for Plex Show...`)

		let searchResults = await this.section.search({
			title: environment.LIBRARY_SERIES_NAME,
		})
		if (searchResults.length < 1) {
			if (!environment.LIBRARY_CREATE_SHOW_IF_NOT_FOUND) {
				Logger.error(
					`Could not find show '${environment.LIBRARY_SERIES_NAME}' in library '${environment.PLEX_LIBRARY_NAME}'...`,
				)
				throw new Error('Show not found')
			}
		} else if (searchResults.length > 1) {
			Logger.error(
				`Could not find show '${environment.LIBRARY_SERIES_NAME}' in library '${environment.PLEX_LIBRARY_NAME}'...`,
			)
			throw new Error('Too many shows found')
		}

		if (searchResults[0]) {
			this.show = searchResults[0]
			Logger.info(`Found Plex Show '${this.show.title}'...`)
		}
	}
}

class PlexSocketNoResponseError extends Error {
	constructor(message?: string, options?: { cause?: unknown }) {
		super(message, options)
		this.name = 'PlexSocketNoResponseError'
	}
}
