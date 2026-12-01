/**
 * What counts as "the same thing" when asking whether something was just played.
 *
 * A station is its name, a track is its video id. Not the URL: a station's stream
 * URL changes when the directory re-resolves it, and the person means the station.
 * Shared by the session (which records it) and `play_music` (which reads it), so
 * the two cannot disagree about what a repeat is.
 */

import type { MediaRequest } from "./types.ts";

export const radioKey = (title: string): string => `radio:${title}`;
export const videoKey = (videoId: string): string => `yt:${videoId}`;

export function mediaKey(req: MediaRequest): string {
  return req.source === "radio" ? radioKey(req.title) : videoKey(req.video_id);
}

/** The video ids among a list of keys, for a search to steer away from. */
export function playedVideoIds(keys: readonly string[]): Set<string> {
  return new Set(keys.filter((k) => k.startsWith("yt:")).map((k) => k.slice(3)));
}
