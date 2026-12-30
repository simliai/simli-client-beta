# Simli Client (Beta)

> [!WARNING]
> **This repository contains experimental, pre-release software.** By installing, copying or otherwise using it, you agree to the [beta terms](#beta-terms) below. For production use, choose the stable SDK: [`simli-client`](https://github.com/simliai/simli-client).

The beta channel of Simli's browser client. New features appear here for evaluation and feedback before they reach the stable SDK, if they do.

## Beta terms

By using this repository, or any package built from it, you acknowledge and agree to the following:

1. **You are opting in to experimental features.** They may run on the client side, in your users' browsers, or on the server side, in Simli's infrastructure, or both. Sessions started with this SDK may be served by experimental models, renderers or services, and not every such change is visible in this repository.
2. **The beta is not held to the same standard as the stable SDK.** It does not carry the same expectations of stability, performance, compatibility, test coverage, documentation or support. Defects, interruptions and incomplete features are to be expected.
3. **It may change or be withdrawn at any time.** APIs, default settings, behaviour and output may change between versions, without prior notice, a deprecation period or a migration path. A feature's presence here is not a commitment to release it.
4. **It is not recommended for production.** If you choose to deploy it, you are responsible for evaluating whether it suits your use, for testing it, and for having a fallback in place.
5. **It is provided "as is", without warranty of any kind,** as set out in the [license](LICENSE). It comes without [service levels or support commitments](#service-levels-and-support).

**If you do not agree, do not use this repository; use the stable SDK instead.**

Some beta features report performance data to Simli by default. See [Performance telemetry](#performance-telemetry) for what is sent, and how to turn it off.

## What's in the beta

| Feature | Runs on | Status |
| --- | --- | --- |
| [Animate](#animate-opt-in-the-avatar-drawn-in-the-browser): the visitor's browser draws the avatar, on WebGPU | Client and server | Experimental, off unless you ask for it |

Sessions use server-rendered video over **LiveKit** by default, as with the stable SDK. With `transport_mode: "animate"`, capable browsers draw Trinity-2 avatars themselves, and the others get server-rendered video. The same `session_token`, minted by `generateSimliSessionToken`, works for all of them.

- [JavaScript SDK guide](https://docs.simli.com/api-reference/javascript), for the stable SDK
- [Trinity-2 avatars](https://docs.simli.com/api-reference/trinity-2): video size and shape, avatar position, [camera](https://docs.simli.com/api-reference/trinity-2/camera), [backgrounds and foregrounds](https://docs.simli.com/api-reference/trinity-2/backgrounds)

## Installation

The beta isn't on npm. Install it from this repository, at a fixed version:

```bash
npm install github:simliai/simli-client-beta#v4.0.0-beta.2
```

It's a package of its own, `simli-client-beta`, so it can be installed next to `simli-client`. Always name a version: without one you get the latest commit, which can break your app at any time.

## Feedback

Please report problems and suggestions in [this repository's issues](https://github.com/simliai/simli-client-beta/issues), not in the stable SDK's. Include the beta version, the browser, the device, and the session ID from the [`destination`](#events) event. Never include an API key or a session token.

## Quick start

### 1. Mint a session token on your server (unchanged from 3.x)

```ts
// server.ts — SIMLI_API_KEY stays on the backend
import express from "express";
import { generateSimliSessionToken } from "simli-client-beta";

const app = express();

app.post("/simli-token", async (_req, res) => {
    const token = await generateSimliSessionToken({
        apiKey: process.env.SIMLI_API_KEY!,
        config: {
            faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
            maxSessionLength: 600,
            maxIdleTime: 180,
        },
    });
    res.json(token);
});
```

### 2. Connect from the browser

```ts
import { SimliClient, LogLevel } from "simli-client-beta";

const token = await fetch("/simli-token", { method: "POST" }).then((r) => r.json());

const client = new SimliClient({
    session_token: token,
    videoElement: document.getElementById("simli-video") as HTMLVideoElement,
    audioElement: document.getElementById("simli-audio") as HTMLAudioElement,
    logLevel: LogLevel.INFO,
});

client.on("speaking", () => console.log("avatar is talking"));

await client.start();
client.sendAudioData(pcm16Chunk);
```

The 3.x constructor (`new SimliClient(session_token, video, audio, null)`) works too.

## Animate (opt-in): the avatar drawn in the browser

It takes three things: `includePackageUrls: true` when you mint the token, `SimliClient.prepare()` when the page loads, and `transport_mode: "animate"` for the session.

```ts
// On your server: also return the links to the avatar's files
const token = await generateSimliSessionToken({
    apiKey: process.env.SIMLI_API_KEY!,
    config: {
        faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11",
        includePackageUrls: true,
    },
});
res.json(token); // the whole object, not only its session_token
```

```ts
// In the browser, as the page loads, not when the call starts
const prepared = SimliClient.prepare();

// Later, for a call
await prepared;
const client = new SimliClient({
    session_token: token, // the whole object: it holds the links to the avatar's files, and which renderer to use
    videoElement,
    audioElement,
    transport_mode: "animate",
    animate: {
        faceId: "c060fe44-9b14-43e8-b92c-83a0e230db11", // if the token doesn't name it
        fallbackTransport: "livekit", // or "p2p", with iceServers
    },
});

client.on("transport", ({ mode }) => console.log("Active transport:", mode)); // "animate" | "livekit" | "p2p"
client.on("fallback", ({ to, reason }) => console.log(`Fell back to ${to}: ${reason}`));
await client.start();
```

**Without the links, the avatar can't load,** and the session uses `fallbackTransport`. They work for 5 minutes, or for `asset_expiry_seconds`, so mint the token shortly before the call. If access to the avatar can't be checked at that moment, the token comes without them, and `warnings` says so: mint another a few seconds later.

A device without WebGPU, or too slow for it, uses `fallbackTransport` with the same token. The `animate` options alone don't turn Animate on: the session then uses LiveKit, and the console says so.

### Preparing the renderer (required for Animate)

`SimliClient.prepare()` gets everything ready that doesn't need the avatar, before there is a session or a token: it benchmarks the GPU, loads the renderer, compiles its shaders and times real frames. That takes a few seconds, more on a first visit. Call it once per page, as early as you can:

```ts
const { ready, fallbackReason } = await SimliClient.prepare();
```

- **A session started before it's done doesn't get Animate.** `start()` and `loadAvatar()` then print a warning and use server-rendered video (`fallbackTransport`), or reject with `allowFailover: false`. The next session gets Animate, once `prepare()` is done.
- `ready: false` means this device can't run Animate, and `fallbackReason` says why. Sessions then use server-rendered video, without a warning.
- What shapes the renderer goes to `prepare()`: `canvas`, `maxResolution`, `minResolution`, `engineOptions`, `probe`, `sharedBundleUrl`. The same options of a session come too late.
- A page that isn't visible doesn't draw, so `prepare()` finishes once it's shown.
- After `SimliClient.destroy_renderer()`, call it again.

`prepare()` loads the renderer this SDK was released with. The session token can name another one, which then replaces it as the session starts, for a second or more. To load the right one from the start, get it on your server and hand it to the page:

```ts
// server: needs your API key. "default" is the one session tokens name
const { wasm_url, wasm_integrity } = await getSimliRendererAsset(apiKey, "default");

// page
await SimliClient.prepare({ wasmUrl: wasm_url, wasmIntegrity: wasm_integrity });
```

- `wasmUrl` has to be `https://assets.simli.ai/sdk/<sha256>`; `prepare()` rejects any other. The download runs only if it matches the SHA-256 in the URL, and `wasmIntegrity` if given. The one a session token names is held to the same.
- The renderer needs a 15 MB file that every avatar and version shares. Its download starts alongside the benchmark, and stops if the device fails that. It's downloaded once per browser and kept in Cache Storage (`simli-renderer`), and again only if it changes. It holds nothing about the visitor.

#### The avatar, ahead of its session

An avatar is another 15 MB or so. If you know which one the visitor is likely to talk to, get it ready right after calling `prepare()`, without waiting for it:

```ts
// server: needs your API key
const { package_urls } = await getSimliFaceAssets(apiKey, faceId);

// page
SimliClient.prepare();
const { downloaded, loaded } = SimliClient.preloadAvatar(faceId, { signedUrls: package_urls, onProgress });
```

- Its files come after those `prepare()` needs, and go on the GPU once `prepare()` is done. A session with the same `faceId` takes it from there, however far it got.
- `downloaded` resolves once the files are here, and `loaded` once the avatar is on the GPU (`false` if a session or another avatar came first). Neither has to be awaited.
- The avatar asked for last counts: one still on its way is stopped. The last two are kept.
- While a session runs, an avatar is only downloaded.

### Resizable avatars

For an element that changes shape, such as one that is wide on a desktop and tall on a phone, use `viewport: "auto"`:

```ts
animate: { faceId, viewport: "auto" }

client.setAnimateViewport("auto");                       // or live, during a session
client.setAnimateViewport({ width: 720, height: 1280 }); // a shape of your own
client.setAnimateViewport("fixed");                      // back to the default
```

- `"auto"` renders one 16:9 picture (1280x720 on capable devices) and shows it by its height. A narrower element crops the sides, and a wider one shows more background. A resize takes no rendering, so the avatar follows a drag as it happens and keeps its size relative to the element's height.
- An avatar's own background comes as three different pictures: wide, square and tall. `"auto"` keeps to the wide one and crops it along with the avatar. The default, `"fixed"`, changes to another when the element's shape does.
- `{ width, height }` renders another shape. Changing it during a session pauses the picture while the renderer rebuilds, for a second or two on some GPUs.
- It never renders more pixels than the GPU benchmark allowed, so a large element shows the picture scaled up.
- WebRTC sessions keep the size they started with.

### Backgrounds and styling

The browser draws the avatar on a transparent canvas, and `background` sets what's behind it. By default, that's the avatar's own background, or the one its token names with `background_id`.

```ts
animate: { faceId, background: "transparent" }

client.setAnimateBackground("transparent");                              // or live, during a session
client.setAnimateBackground("https://example.com/office.jpg");           // an image
client.setAnimateBackground("linear-gradient(160deg, #1e293b, #0f172a)"); // any CSS background
client.setAnimateBackground("default");                                  // back to the default
```

- `"transparent"`, or `null`, shows whatever your page has behind the avatar.
- An image's URL has to start with `https://`, `http://`, `/`, `data:` or `blob:`. It covers the element, centred. Anything else is taken as a CSS `background` value, so for another fit, write it out: `url("/office.jpg") center / contain no-repeat`.
- `setBackground()` and `setForeground()`, which take the id of an upload, are for server-rendered video. On Animate they change nothing and send a `warning` event: use `setAnimateBackground()`, and lay your own element over the avatar for a foreground.

#### A video behind the avatar

Put your own `<video>` behind the avatar's, and use `background: "transparent"`:

```html
<div class="stage">
    <video class="backdrop" src="/office.mp4" autoplay muted loop playsinline></video>
    <video id="simli-video" class="avatar" autoplay playsinline></video>
</div>
<audio id="simli-audio" autoplay></audio>
```

```css
.stage {
    position: relative;
    aspect-ratio: 16 / 9;
}
.backdrop,
.avatar {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
}
```

#### Styling the avatar

On Animate, the avatar is a `<canvas>` that the SDK puts right after your `videoElement`, which it hides during the session.

- **Style it with classes.** The canvas gets the classes of your `videoElement`, and its inline `width`, `height`, `object-fit` and `object-position`. It doesn't get the element's `id` or other inline styles, so a rule for `#simli-video` doesn't reach it.
- To style only the canvas, use `canvas[data-simli-animate]`.

#### When transparency isn't available

Server-rendered video always has a background. A session that falls back to it covers what's behind the avatar, so check that your page looks right that way too. The `transport` event says which one a session uses. `useVideoElement: true` also gives a video without transparency.

### Turning Animate off

Leave `transport_mode` out, or pass `"livekit"` or `"p2p"`. `force_webrtc: true` turns it off whatever `transport_mode` says, which suits a switch of your own. An explicit `force_webrtc: false` turns it on, with `transport_mode` as the fallback.

### Whether a device can run Animate

A session should never run under 20 fps, so `prepare()` rules slow devices out, in two steps:

1. A short benchmark estimates how long a frame will take, and picks the resolution. Over 33 ms at the smallest size, it rules the device out. `probe: { maxFrameMs }` in `prepare()` changes that.
2. The renderer then draws a made-up avatar, as heavy as a real one, off-screen, and times it. Some GPUs, phones' above all, are several times slower at that than the benchmark says. Over 40 ms a frame (25 fps), the device goes without Animate: GPUs slow down as they get hot, and that leaves room above 20. A frame that takes over the limit and over 4 times the benchmark's estimate is timed once more, 5 seconds later, to the same limit: the GPU may only have been busy. Until then `prepare()` isn't done, and a session started meanwhile uses server-rendered video.

The first avatar loaded is timed as well, for about a dozen frames (0.2 s, up to about 1 s on a slow GPU), and may take 50 ms (20 fps). Over that, `loadAvatar()` or `start()` falls back to WebRTC, or rejects with `allowFailover: false`, and `prepare()` then returns `ready: false` for the rest of the page.

Change the limit with `maxMeasuredFrameMs`, in `prepare()` and in `animate`; the avatar gets a quarter more. `0` turns it off. Renderers before 2026-12-29.1 have no made-up avatar: with one of those, the first avatar has to keep to the 40 ms.

A call is watched too. If the GPU can't keep it over 20 fps for 10 seconds while the page is visible, the call goes on as it is, but the page's next sessions use server-rendered video, and `prepare()` returns `ready: false`. A bad connection doesn't count. `maxMeasuredFrameMs: 0` in `animate` turns this off as well.

The next frame is always prepared while the GPU draws the current one, so that a GPU that needs more than 33 ms a frame doesn't miss every other screen refresh. `animate: { engineOptions: { inflight: 1 } }` turns that off. With it on, the frame time `stats()` and telemetry give includes the wait behind the frame before: compare frame rates, not milliseconds, with older versions.

### Performance telemetry

A session that asks for Animate reports how the avatar renders to `https://api.simli.ai`: the client's and the renderer's version, the GPU's vendor, model and WebGPU features, the OS, the browser and its major version, the transport used and why Animate wasn't, if so, and frame rates, once at the start, every 10 seconds after that and once at the end. Time the page spends hidden isn't counted. It never includes the session token, the face ID, cookies or anything that identifies the visitor or the device.

Other sessions send nothing, except that one with `force_webrtc: true` says so once. It's on by default, whatever the account's `training_allowed` says, and off for browsers that send Global Privacy Control. To turn it off, for example until a visitor has agreed to analytics, pass `telemetry: false`.

With `animate: { allowFailover: false }`, a failure is reported as going on with `fallbackTransport`: set it to what your app uses instead. For a call you start without a `SimliClient`, because `SimliClient.prepare()` said the device can't run Animate, or one you gave up on because it took too long, report it yourself:

```ts
SimliClient.reportAnimateFailure({ reason: prepared.fallbackReason, transport: "p2p" });
```

Only the reason's category is sent, not its text. For an avatar you gave up on, say `"the avatar took too long to download"` if its files hadn't all arrived, and `"the avatar took too long to load"` if they had. Pass `telemetry: false` here too for a visitor who hasn't agreed.

## Quick start (Forced LiveKit WebRTC mode)

### 1. Mint a session token on your server

Your API key must never reach the browser. Mint a session token on your backend and send only the token to the page. `generateSimliSessionToken` runs in Node 18+ (it uses `fetch`):

```ts
// server.ts runs on your backend, where SIMLI_API_KEY stays secret
import express from "express";
import { generateSimliSessionToken } from "simli-client-beta";

const app = express();

app.post("/simli-token", async (_req, res) => {
    const { session_token } = await generateSimliSessionToken({
        apiKey: process.env.SIMLI_API_KEY!,
        config: {
            faceId: "bf13113a-355a-4d97-8b90-4edccd1da7b2",
            maxSessionLength: 600, // seconds
            maxIdleTime: 180, // seconds
        },
    });
    res.json({ session_token });
});

app.listen(3000);
```

On other backends, POST the same JSON config to `https://api.simli.ai/compose/token` with your key in the `x-simli-api-key` header.

### 2. Connect from the browser

```html
<video id="simli-video" autoplay playsinline></video>
<audio id="simli-audio" autoplay></audio>
```

```ts
import { SimliClient, LogLevel } from "simli-client-beta";

const video = document.getElementById("simli-video") as HTMLVideoElement;
const audio = document.getElementById("simli-audio") as HTMLAudioElement;

const { session_token } = await fetch("/simli-token", { method: "POST" }).then((r) => r.json());

// null: LiveKit mode needs no ICE servers
const client = new SimliClient(session_token, video, audio, null, LogLevel.INFO);

client.on("speaking", () => console.log("avatar is talking"));
client.on("stop", () => console.log("session ended"));

try {
    await client.start(); // resolves once the first video frame is on screen
} catch (reason) {
    // e.g. "ERROR: INVALID_FACE_ID": the server refused the session
    console.error("Simli could not start:", reason);
}

// pcm16Chunk: a Uint8Array of 16-bit PCM, 16 kHz, mono audio
client.sendAudioData(pcm16Chunk);

// Later, to hang up
await client.stop();
```

Create the client just before you call `start()`: the constructor already opens the signaling connection. A client is good for one session. To reconnect, mint a new token and create a new `SimliClient`.

## Trinity-2: a 16:9 session

A Trinity-2 face takes framing fields in its token request. This one streams a 1280x720 (16:9) video, with the avatar centred at the bottom and the camera zoomed in a little:

```ts
// On your server
const { session_token, warnings } = await generateSimliSessionToken({
    apiKey: process.env.SIMLI_API_KEY!,
    config: {
        faceId: "bf13113a-355a-4d97-8b90-4edccd1da7b2",
        streaming_width: 1280,
        streaming_height: 720,
        avatar_position_x: 0.5,
        avatar_position_y: 1,
        camera: { zoom: 1.2 },
        // background_id: "<id returned by POST /assets/backgrounds>",
    },
});
// warnings lists out-of-range camera values and background/foreground ids
// that were dropped. The token is minted regardless.
```

Width and height must each be at least 512 and make a 1:1, 16:9 or 9:16 frame. Other faces ignore these fields, but they are still checked.

While the session runs, you can move the camera and swap the uploaded background or foreground. Each `setCamera` call replaces the whole camera, the starting one included, so fields you leave out go back to neutral:

```ts
// Before start(): out-of-range camera values and ignored changes arrive here
client.on("warning", (message) => console.warn(message));

// Glide over 2 seconds: zoom in, and orbit 20 degrees round to the camera's right.
// Then switch the background.
client.setCamera({ zoom: 1.5, orbit_y_off: 20 }, { lerpSeconds: 2 });
client.setBackground("6f1c2a9e-1b2c-4d3e-8f90-0123456789ab");

// Later, cut back to the avatar's own framing and background, and take the foreground away
client.setCamera(null);
client.setBackground(null);
client.setForeground(null);
```

See [Trinity-2 avatars](https://docs.simli.com/api-reference/trinity-2) for how to make a Trinity-2 face, and for the framing, camera and background details.

## Errors and retries

- **The server refuses the session**, for example for an expired token, an unknown face or a rate limit. `start()` rejects at once with the server's message, a string such as `"ERROR: SESSION_TOKEN_EXPIRED"` or `"ERROR: INVALID_FACE_ID"`. It does not retry.
- **The network fails**: the websocket can't connect or drops, the LiveKit room can't be joined, or an attempt takes more than 15 seconds. These are the only failures `start()` retries, up to 10 times, then it rejects with `Error("Too Many Retry Attempts Failed to connect")`. It waits 1 second before the first retry and doubles the wait each time, up to 16 seconds (1, 2, 4, 8, 16, 16 … s), plus up to 20% at random so that many clients don't retry in lockstep. Your event handlers stay registered across retries.
- **Anything else goes wrong before the first frame**, such as a server message this version of the SDK doesn't recognise, or an exception while setting up the connection. `start()` rejects at once with that message or exception, as is, and logs it at error level as `Unknown error from Simli: <message>`. It does not retry. Once the session has started, an unrecognised message doesn't end it: it fires `unknown` and is logged as a warning.
- `generateSimliSessionToken` throws the response body when the API answers with an error status. Examples are an invalid face id, missing billing information, no minutes left, and an unsupported video size (`422`).

## API

The package exports `SimliClient`, `generateSimliSessionToken`, `generateIceServers` and `LogLevel`, plus the types `SimliSessionRequest`, `SimliSessionToken` and `CameraSetting`.

### `generateSimliSessionToken(request, SimliURL?)`

```ts
generateSimliSessionToken(
    request: { config: SimliSessionRequest; apiKey: string },
    SimliURL: string = "https://api.simli.ai",
): Promise<SimliSessionToken>
```

Run it on your server. It throws the response body text on a non-2xx response.

```ts
interface SimliSessionRequest {
    faceId: string;
    handleSilence?: boolean; // default true. Set false when streaming with listenToMediastreamTrack
    maxSessionLength?: number; // seconds, default 3600
    maxIdleTime?: number; // seconds, default 300
    sessionAggregator?: string | null;
    startFrame?: number; // default 0
    audioInputFormat?: string; // default "pcm16", the only format supported

    // Trinity-2 faces only
    streaming_width?: number; // pixels, at least 512, default 768
    streaming_height?: number; // pixels, at least 512, default 768. With width: 1:1, 16:9 or 9:16
    avatar_position_x?: number; // 0 (left) to 1 (right), default 0.5
    avatar_position_y?: number; // 0 (top) to 1 (bottom), default 1
    camera?: CameraSetting | null; // starting camera, leave out to keep the avatar's framing
    background_id?: string | null; // an id from POST /assets/backgrounds
    foreground_id?: string | null; // an id from POST /assets/foregrounds

    // Animate only
    includePackageUrls?: boolean; // default false. Return links to the avatar's files, which Animate needs
    asset_expiry_seconds?: number; // how long those links work, 60 to 86400, default 300
    styleId?: string | null; // the avatar's style
    wasmVersion?: string | null; // a renderer version, leave out for the default

    token_expiry_seconds?: number; // how long the token can start a session, 60 to 86400, default 300
}

interface SimliSessionToken {
    session_token: string;
    warnings: string[]; // out-of-range camera values, dropped background/foreground ids
    training_allowed?: boolean; // whether the account lets Simli train on its data. No effect on telemetry
    protocol_version?: number | null; // Animate WS wire protocol version (e.g. 2)

    // Only with includePackageUrls
    package_urls?: Record<string, string> | null; // links to the avatar's files, by path
    package_urls_expires_at?: number | null; // Unix timestamp (seconds)
    background_url?: string | null; // the session's background
    wasm_url?: string | null; // the renderer (https://assets.simli.ai/sdk/<hash>)
    wasm_integrity?: string | null; // Subresource Integrity hash (sha384-...)
}

// Offsets on top of the avatar's own framing. Every field left out is neutral.
// Values outside the supported range are still applied, with a warning.
interface CameraSetting {
    pos_x_off?: number; // moves the avatar right, in half canvas widths, -10 to 10
    pos_y_off?: number; // moves the avatar down, in half canvas heights, -10 to 10
    pos_z_off?: number; // metres the camera backs away (negative moves in), -5 to 5
    rot_x_off?: number; // degrees the camera tilts up, -180 to 180
    rot_y_off?: number; // degrees the camera pans right, -180 to 180
    rot_z_off?: number; // degrees the camera rolls clockwise, -180 to 180
    zoom?: number; // multiplies the avatar's zoom, 1 is no change, above 0 up to 4
    orbit_x_off?: number; // degrees the camera orbits up over the head, -80 to 80
    orbit_y_off?: number; // degrees the camera orbits round to its right, -180 to 180
}
```

### `generateIceServers(apiKey, SimliURL?)`

```ts
generateIceServers(apiKey: string, SimliURL: string = "https://api.simli.ai"): Promise<RTCIceServer[]>
```

Fetches ICE servers for P2P mode. It takes your API key, so run it on your server. It never throws: if the request fails, it returns Google's public STUN server.

### `new SimliClient(...)`

```ts
new SimliClient(
    session_token: string,
    videoElement: HTMLVideoElement,
    audioElement: HTMLAudioElement,
    iceServers: RTCIceServer[] | null, // P2P only, pass null for LiveKit
    logLevel: LogLevel = LogLevel.DEBUG,
    transport_mode: "livekit" | "p2p" | "animate" = "livekit",
    signaling: "websockets" = "websockets",
    SimliWSURL: string = "wss://api.simli.ai",
    audioBufferSize: number = 3000,
)
```

- `logLevel`: `LogLevel.DEBUG`, `INFO`, `ERROR` or `CRITICAL`. `DEBUG` logs every message and audio chunk, so use `INFO` or `ERROR` in production. Warnings, such as `warning` events and unrecognised messages, are logged at `INFO` and `DEBUG`.
- `SimliWSURL`: must start with `ws://` or `wss://`, with no trailing `/`.
- `audioBufferSize`: samples per chunk sent by `listenToMediastreamTrack` and `listenToAudioElement`. Must be a positive integer. 3000 samples is 187.5 ms at 16 kHz.

The constructor throws on an invalid `audioBufferSize` or `SimliWSURL`, and in `"p2p"` mode when `iceServers` is null or empty.

### Methods

| Method | Description |
| --- | --- |
| `start(): Promise<void>` | Connects and resolves when the first video frame is on screen. See [Errors and retries](#errors-and-retries). It throws if the client was already stopped. |
| `stop(): Promise<void>` | Ends the session and closes the connection. The client can't be started again. |
| `sendAudioData(audioData: Uint8Array)` | Sends 16-bit PCM, 16 kHz, mono audio. It plays after any audio already queued. Throws if the connection isn't open. |
| `sendAudioDataImmediate(audioData: Uint8Array)` | Drops any queued audio and plays this chunk right away. |
| `ClearBuffer()` | Drops any queued audio, so the avatar stops talking. Use it when the user interrupts. |
| `listenToMediastreamTrack(track: MediaStreamTrack)` | Streams an audio track, such as a microphone or a TTS WebRTC track, to Simli. |
| `listenToAudioElement(audioEl: HTMLAudioElement)` | Streams what an `<audio>` element plays to Simli, and mutes that element locally. You hear the avatar through `audioElement` instead. An element can only be captured once. |
| `setBackground(backgroundId: string \| null)` | Trinity-2 only. Shows one of your uploaded backgrounds behind the avatar. `null` goes back to the avatar's own. It applies a moment later, once loaded, and the last call wins. Throws if the id isn't a 36-character UUID. A refusal arrives as a `warning` event. |
| `setAnimateBackground(background: string \| null)` | Animate only. Sets what's behind the avatar: `"transparent"` or `null`, an image URL, a CSS `background` value, or `"default"`. See [Backgrounds and styling](#backgrounds-and-styling). |
| `setForeground(foregroundId: string \| null)` | Trinity-2 only. Lays one of your uploaded foregrounds over the avatar. `null` removes it. Otherwise it works like `setBackground`. |
| `setCamera(camera: CameraSetting \| null, options?: { lerpSeconds?: number })` | Trinity-2 only. Moves the camera, as offsets on top of the avatar's own framing. Each call replaces the whole camera, the starting one included: fields left out are neutral, and `null` goes back to the avatar's own framing. It cuts, unless `lerpSeconds` is above 0: then it glides there over that many seconds, from wherever the camera is now. A value outside its supported range is applied all the same, with a `warning` event. Throws on a value that isn't a finite number, and if the connection isn't open. |
| `on(event, callback)` | Registers an event handler. Register handlers before `start()`. They stay registered across retries. |
| `off(event, callback)` | Removes an event handler. Throws if that event never had a handler. |

### Events

```ts
client.on("error", (detail) => console.error(detail));
```

| Event | Callback | Fires when |
| --- | --- | --- |
| `start` | `() => void` | The first video frame is on screen, and `start()` resolves. |
| `stop` | `() => void` | The server ended the session. The connection is closed. |
| `error` | `(detail: string) => void` | The server reported an error or closed the session with a reason, in a message starting `ERROR`, `RATE` or `CLOSING`. The connection is closed. During `start()`, `start()` rejects with the same `detail`. |
| `startup_error` | `(message: string) => void` | The signaling websocket failed, for example on a network error or a refused connection, and `message` is `"Websocket Failed"`. Or the LiveKit room couldn't be joined, and `message` is `"LiveKit join failed: <reason>"`. It fires on each failed attempt, and `start()` retries. |
| `speaking` | `() => void` | The avatar started speaking. |
| `silent` | `() => void` | The avatar stopped speaking. |
| `ack` | `() => void` | The server acknowledged a message, such as an audio chunk. |
| `video_info` | `(serialized_info: string) => void` | Video metadata arrived, as JSON: `{"video_metadata": {"fps", "width", "height"}}`. |
| `destination` | `(serialized_info: string) => void` | The server assigned the session, as JSON: `{"destination", "session_id"}`. Include it when you report an issue. |
| `connection_info` | `(serialized_info: string) => void` | The WebRTC answer or the LiveKit room details arrived. For internal use. |
| `warning` | `(message: string) => void` | The server answered `setCamera`, `setBackground` or `setForeground`. Either a camera value is outside its supported range and was applied all the same (`"WARNING: camera zoom 6.0 is outside its supported range (0.0, 4.0]; applied as is"`), or the change was ignored (`"Invalid camera override received"`, `"background <id> is not one of your uploaded backgrounds, ignoring"`, `"Selected model does not support camera overrides"` on a face that isn't Trinity-2). The session goes on. Before 3.2.0 these arrived as `unknown`. |
| `unknown` | `(message: string) => void` | Any other server message. Before the first frame it also makes `start()` reject (see [Errors and retries](#errors-and-retries)). After that the session goes on. |

## P2P mode (opt-in)

P2P mode connects straight to Simli over WebRTC, without LiveKit. It needs ICE servers, and strict firewalls can block it. LiveKit is the default and the recommended mode. Versions up to 3.1.0 defaulted to P2P, so pass `"p2p"` explicitly to keep using it.

```ts
// On your server, alongside the session token
import { generateIceServers } from "simli-client-beta";
const iceServers = await generateIceServers(process.env.SIMLI_API_KEY!);
```

```ts
// In the browser, with the session_token and iceServers your server returned
const client = new SimliClient(session_token, video, audio, iceServers, LogLevel.INFO, "p2p");
await client.start();
```

If three P2P attempts in a row fail, `start()` makes the remaining retries in LiveKit mode.

## License

MIT

## Service levels and support

The beta is provided without any service level agreement (SLA) or support commitment. Any uptime, performance, response-time or support commitments that apply to Simli's stable products do not extend to this repository, to packages built from it, or to the experimental server-side features used through it, unless Simli has agreed otherwise with you in writing.

Feedback and issue reports are welcome and are reviewed as time allows, but a response, a fix or a release date is not guaranteed.
