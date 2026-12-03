# BarkOff

**BarkOff** is a React Native (Expo) app that listens for dog barks and automatically plays calming sounds. It also tracks listening sessions and shows reports/analytics.

## Features

- **Bark detection**: Listens for sounds that are loud relative to the room *and* that an on-device classifier recognises as a dog. Loudness sets the level. See [How bark detection works](#how-bark-detection-works).
- **Auto-response**: Plays a selected calming recording per detected level (with a configurable cooldown).
- **Session tracking**: Logs bark events during a listening session.
- **Reports**: Visual breakdown of sessions/events (charts).
- **Customization**: Pet profile, sensitivity, thresholds, cooldown, and per-level sound recordings.

## Tech stack

- **Expo SDK**: 54
- **React Native**: 0.81.5
- **TypeScript**: ~5.9
- **Navigation**: Expo Router (file-based routing)
- **State**: Zustand + AsyncStorage persistence
- **Audio**: `expo-av` / `expo-audio`
- **Charts**: `react-native-chart-kit`

## Project structure

- **Routes**: `app/`
  - Tabs: `app/(tabs)/index.tsx`, `reports.tsx`, `settings.tsx`
  - Listening mode: `app/(tabs)/listening.tsx` (hidden from the tab bar)
  - Session report: `app/session-report/[id].tsx`
- **Bark detection**:
  - `services/barkHandler.ts`: session wiring (audio source, clips, cooldown)
  - `services/barkPipeline.ts`: stage 1 + stage 2 decision and pause rules (pure, tested)
  - `services/barkDetector.ts`: loudness detector with adaptive noise floor (pure, tested)
  - `services/levelMeter.ts`: live level for calibration in Settings
  - `modules/bark-listener/`: local native module (Android Kotlin, iOS Swift)
- **Audio recording/playback**: `services/audioService.ts`
- **Persisted app state**: `store/appStore.ts`

## Getting started

### Prerequisites

- Node.js + npm
- Expo CLI (recommended via `npx expo ...`)

### Install

```bash
npm install
```

### Run (development)

```bash
npm run start
```

Then open on:
- **Development build** (required for the real detector: the native `bark-listener` module isn't in Expo Go)
- **Expo Go** (UI work only: detection falls back to loudness-only expo-av metering)
- **Android emulator / iOS simulator**

Useful scripts (from `package.json`):

```bash
npm run start
npm run android
npm run ios
npm run web
npm run lint
npm test     # detector + pipeline unit tests (node:test, no device needed)
```

## How bark detection works

```
mic ─► 50 ms frames (RMS dBFS) ─► stage 1: loudness detector ─► candidate bark
 │                                                                │
 └─► sound classifier (~1 s windows, every 0.5 s) ─► dog score ───┤
                                                                  ▼
                                                 count it / ignore it
```

1. **Capture**: `modules/bark-listener` reads raw PCM.
   - Android: `AudioRecord`, `VOICE_RECOGNITION` source, so no automatic gain control.
   - iOS: `AVAudioEngine`.
   - Every 50 ms of audio becomes one level. All times use the audio clock, so slow JS can't skew them.
2. **Stage 1, loudness** (`barkDetector.ts`): a frame must rise above the room's adaptive noise floor by the level's threshold (Settings → sensitivity), with bark-like attack and duration.
   - For the first ~2.5 s of a session it only learns the room (*arming*). It starts once two consecutive 1 s windows agree within 1.5 dB, or after 8 s at most. Start-up noise and mic warm-up therefore can't trigger it.
3. **Stage 2, "is it a dog?"** (`barkPipeline.ts`): a candidate counts only if a classifier window overlapping it scores ≥ 0.3 on dog sounds.
   - Android uses YAMNet through MediaPipe. iOS uses Apple's built-in SoundAnalysis classifier.
   - This adds ~0.3–1 s of latency. If the classifier doesn't answer within 3 s, the bark is counted anyway. If the classifier is missing or stops producing results, detection falls back to loudness only.
4. **Pauses**: detection doesn't listen:
   - while the app's own calming clip plays, plus 600 ms;
   - for 1.5 s after a volume-button press. Candidates that started up to 1 s before the press are also dropped, because handling the phone is loud at the mic.

In Expo Go or on web there's no native module. Detection then uses expo-av metering, with stages 1 and 4 only (no classifier, no volume events).

Every accept/reject decision is kept in memory (`getDetectionLog()` in `barkHandler.ts`). Dev builds also log it to the console as `[bark] ACCEPT …` / `[bark] REJECT …`.

### Checking it on a device

The native code must be tested in a development build (`eas build --profile development`):

- Start a session and stay silent. It should show "Getting to know the room…", then "Listening", with no barks.
- Press the volume buttons during a session. It should briefly show "Paused" and log no bark.
- Clap, knock or talk loudly. These should show "Ignored a sound that wasn't a dog".
- Play a dog-bark video from another device. It should count, at the right level, with a calming clip.
- Lock the screen for a few minutes and bark again. It should still count (Android shows a "BarkOff is listening" notification).

## Permissions & background audio

This app requires microphone access to detect barks:

- **iOS**: `NSMicrophoneUsageDescription` is configured in `app.json`.
- **Android**: requests:
  - `android.permission.RECORD_AUDIO`
  - `android.permission.MODIFY_AUDIO_SETTINGS`
  - `android.permission.FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_MICROPHONE`: keeps listening with the screen off. Google Play requires a foreground-service declaration (type: microphone) in the Play Console for this.
  - `android.permission.POST_NOTIFICATIONS`: shows the "BarkOff is listening" notification on Android 13+

Background audio mode is enabled on iOS (`UIBackgroundModes: ["audio"]`) so listening/playback can continue when appropriate.

## Builds (EAS)

This project includes `eas.json` with `development`, `preview`, and `production` profiles.

### Preview APK (Android)

```bash
eas build -p android --profile preview
```

### Development build (internal distribution)

```bash
eas build --profile development
```

### Production (AAB)

```bash
eas build -p android --profile production
```

## Troubleshooting

- **Microphone permission denied**: Ensure permission prompts are accepted in the OS settings, then restart the app.
- **No sound plays on detection**: Add recordings in **Settings** first (the bark handler preloads recordings from the persisted store).
- **Weird audio behavior on device**: Use an EAS **development build**. Expo Go doesn't include the native detector.
- **A bark wasn't counted, or something else was**: check the `[bark]` lines in the dev console. Each one shows the level, dB above the room, dog score, top label and why it was accepted or rejected.

## Reset starter scaffolding (optional)

If you still need it, the original Expo template reset script exists:

```bash
npm run reset-project
```
