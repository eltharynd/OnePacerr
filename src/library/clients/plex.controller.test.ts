import { NotFoundError } from '@ctrl/plex'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import environment from '../../environment.js'
import type { EpisodeMetadata } from '../../metadata/metadata.model.js'
import { PlexController } from './plex.controller.js'

const episode = { arc: 1, episode: 1 } as EpisodeMetadata

describe('Plex show not indexed yet', () => {
	let controller: PlexController
	let search: ReturnType<typeof vi.fn>
	let show: {
		title: string
		episode: ReturnType<typeof vi.fn>
	}
	const createShow = environment.LIBRARY_CREATE_SHOW_IF_NOT_FOUND

	beforeEach(() => {
		vi.spyOn(PlexController.prototype, 'prepareWebSocket').mockReturnValue()
		environment.LIBRARY_CREATE_SHOW_IF_NOT_FOUND = true

		show = {
			title: 'One Pace',
			episode: vi.fn(async () => ({
				media: [{ parts: [{ file: '/tv/One Pace/S01E01.mkv' }] }],
				editSortTitle: vi.fn(),
			})),
		}
		search = vi.fn(async () => [])

		controller = new PlexController({
			baseUrl: 'http://localhost:32400',
			token: 'token',
		})
		Object.assign(controller, { section: { search } })
	})

	afterEach(() => {
		environment.LIBRARY_CREATE_SHOW_IF_NOT_FOUND = createShow
		vi.useRealTimers()
		vi.restoreAllMocks()
	})

	it('reports the episode as absent', async () => {
		await expect(
			controller.getExistingLibraryEpisodeFile(episode),
		).resolves.toBeNull()
	})

	it('finds the show once Plex has indexed it', async () => {
		await controller.getExistingLibraryEpisodeFile(episode)
		search.mockResolvedValue([show])

		await expect(
			controller.getExistingLibraryEpisodeFile(episode, true),
		).resolves.toBe('/tv/One Pace/S01E01.mkv')
	})

	it('finds the show when updating the first episode', async () => {
		vi.useFakeTimers()
		search.mockResolvedValueOnce([]).mockResolvedValue([show])

		const update = controller.updateEpisodeMetadata(episode)
		await vi.runAllTimersAsync()
		await update

		expect(search).toHaveBeenCalledTimes(2)
		expect(show.episode).toHaveBeenCalledTimes(1)
	})

	it('still fails when creating the show is disabled', async () => {
		environment.LIBRARY_CREATE_SHOW_IF_NOT_FOUND = false

		await expect(
			controller.getExistingLibraryEpisodeFile(episode),
		).rejects.toThrow('Show not found')
	})

	it('still throws Plex errors other than a missing episode', async () => {
		search.mockResolvedValue([show])
		show.episode.mockRejectedValueOnce(new NotFoundError('missing'))
		await expect(
			controller.getExistingLibraryEpisodeFile(episode),
		).resolves.toBeNull()

		show.episode.mockRejectedValueOnce(new Error('Plex is down'))
		await expect(
			controller.getExistingLibraryEpisodeFile(episode),
		).rejects.toThrow()
	})
})
