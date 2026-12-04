
# tarsier-player

A video-on-demand player based on hls.js and Plyr, with **HLS segment encryption**, **short-lived playback authorization**, a pre-roll, and an entitlement-gated preview. See the [encrypted playback design](docs/encrypted-vod-design.md).

## Run the local demo

Install Node.js 22 or newer and make FFmpeg and FFprobe available on your PATH. The packaging scripts accept executable paths through the FFMPEG and FFPROBE environment variables.

```sh
npm ci
npm run demo:media
npm start
```

Open http://127.0.0.1:4173. The demo plays a three-second pre-roll and a ten-second encrypted preview. Select **模拟解锁并续播** to grant the demo entitlement and continue into the full video. **重置试看** revokes that demo entitlement. The demo uses generated test video and listens on loopback.

## Package a video

```sh
npm run package:vod -- ./source.mp4 .media demo 10
```

The last argument is the preview duration in seconds. Packaging publishes independent encrypted 360p and 720p HLS renditions for the preview and full video. Keep the media output outside publicly served folders. The catalog and keys are server inputs and the original video stays at its input path. Restart the demo after repackaging so it loads the new catalog. Run one packaging command at a time per output directory.

## Integrate with a host

- Instantiate the TarsierPlayer module with the video element, hls.js, Plyr, and host callbacks for session creation, refresh, close, entitlement unlock, and optional playback event reporting. Supply the pre-roll decision to start playback. The host owns payment and account UI.
- Mount createPlaybackHandler behind HTTPS with an application login session and server-side entitlement provider. Supply a random signing key of at least 32 bytes, the HTTPS origin, and the private media directory. Media cookies are scoped to the asset version and playback session. Keep the browser page, API, and media on the same origin for the supplied client.
- The supplied server serves media from disk and keeps playback sessions in memory. For a production rollout, provide shared session storage for multiple instances, integrate your login and entitlement service, and configure private CDN delivery. If a CDN caches encrypted segments, verify the credential before cache lookup and normalize the cache key to the authorized asset version and file. Keep key responses out of caches.
- Preview and full media have separate encryption keys and delivery paths. Entitled clients can still retain content or record playback. The player exposes playback controls without a download control.

## Verify

```sh
npm test
```

The tests cover unauthenticated media access, cross-session isolation, key delivery, expiry, refresh, entitlement revocation, and event validation.

Dependencies retain their upstream terms. [hls.js uses Apache-2.0](https://github.com/video-dev/hls.js/blob/master/LICENSE) and [Plyr uses MIT](https://github.com/sampotts/plyr/blob/master/LICENSE.md).
