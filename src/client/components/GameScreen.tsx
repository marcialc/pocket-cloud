import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { Session } from "../App";
import type { SaveVersion } from "../../shared/api";
import { LINK_REQUEST_TIMEOUT_MS, type IncomingLinkRequest, type OutgoingLinkRequest, type PlugResponse } from "../../shared/link";
import type { Profile, PutPresenceResponse } from "../../shared/social";
import { PLATFORMS, buttonLabel, type PlatformId } from "../../shared/platforms";
import { gameName } from "../../shared/shelf";
import { bindKeyboard } from "../emulator/controls";
import { bindGamepads, menuHeld, padsInUse, pollGamepads } from "../emulator/gamepad";
import { createEmulator } from "../emulator/createEmulator";
import type { Emulator } from "../emulator/Emulator";
import { LinkEmulator, unlockLinkAudio } from "../emulator/LinkEmulator";
import { scoreWatcherFor } from "../emulator/scoreWatch";
import { keyLabel, type KeyBindings } from "../emulator/keyBindings";
import { displayName } from "../emulator/rom";
import { loadPreferences, resetCloudRomsChoice, savePreferences, type Preferences } from "../preferences";
import { signOut } from "../saves/authApi";
import { fetchCloudSave } from "../saves/cloudApi";
import { lockGame, waitForGame, type GameLock } from "../saves/gameLock";
import {
  LinkError,
  fetchLinkStatus,
  linkErrorMessage,
  linkSocketUrl,
  plugIn,
  takeLinkSave,
  unplug,
  type LinkSave,
  type LinkStatus,
} from "../saves/linkApi";
import { resetPlayerKey } from "../saves/identity";
import { declineLinkRequest, reportScore } from "../saves/socialApi";
import { clearCloudSyncState } from "../saves/localSaves";
import { resumeKeeper, resumeStateFor, sramHashOf } from "../saves/resumeStates";
import { ScreenKeeper } from "../saves/saveShots";
import { SaveSync, type SyncStatus } from "../saves/SaveSync";
import { CloudPanel } from "./CloudPanel";
import { ConflictPause } from "./conflictPause";
import { ControlsPanel } from "./ControlsPanel";
import { FriendsPanel } from "./FriendsPanel";
import { LinkPanel } from "./LinkPanel";
import { Modal } from "./Modal";
import { MOTION_DURATION_MS, MotionArt, MotionCue, useMotionCue } from "./MotionArt";
import { backupName, downloadBytes } from "./download";
import { Brand, Icon, Ridges, type IconName } from "./icons";
import { SaveChoice } from "./SaveChoice";
import { SaveGallery } from "./SaveGallery";
import { ScreenSizeSlider } from "./ScreenSizeSlider";
import { describeStatus, SyncBadge } from "./SyncBadge";
import { TouchControls } from "./TouchControls";
import { useDialog, useExit } from "./useDialog";

type Props = {
  session: Session;
  prefs: Preferences;
  onPrefs: (patch: Partial<Preferences>) => void;
  /** Signed in with an email account (controls are saved to it). */
  signedIn: boolean;
  /** Link requests from the last presence heartbeat (App.tsx): one waiting for this player, and how theirs stands. */
  linkRequests: PutPresenceResponse;
  onEject: () => void;
};

const DIM_AFTER_MS = 2500;
/** How long the "saved" cue rests on screen. */
const SAVE_CUE_HOLD_MS = 1400;
/** The resume cue is a small badge too, so it never covers the game that just started. */
const RESUME_CUE = { label: "RESUMED", holdMs: 900, compact: true } as const;
/** How often the spot to carry on from is snapshotted while playing, in case the tab dies before leaving cleanly. */
const RESUME_SNAPSHOT_MS = 30_000;
// iPhone Safari can't make a page element fullscreen, so the button is hidden there.
const CAN_FULLSCREEN = document.fullscreenEnabled === true;
/** How often the link's state is checked while waiting for the friend or linked. */
const LINK_POLL_MS = 2000;

/** Waiting this much longer than a link request lasts with no word on it from the server: it was lost (a restart). */
const LOST_REQUEST_GRACE_MS = 15_000;

/**
 * A link cable session with a friend (GBA only). While it's on, the game runs
 * on the link server: the local emulator is paused and a LinkEmulator shows
 * the streamed screen and takes the buttons. `request`: plugged in by asking
 * the friend, waiting for their answer (the heartbeat brings it).
 */
type LinkSession = {
  friend: Profile;
  phase: "plugging" | "waiting" | "linked" | "unplugging";
  request?: { id: string; askedAt: number };
};

export function GameScreen({ session, prefs, onPrefs, signedIn, linkRequests, onEject }: Props) {
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [emulator, setEmulator] = useState<Emulator | null>(null);
  const [sync, setSync] = useState<SaveSync | null>(null);
  const [keepSpot, setKeepSpot] = useState<(() => Promise<void>) | null>(null);
  const [status, setStatus] = useState<SyncStatus>({ state: "idle" });
  const [showInsert, setShowInsert] = useState(true);
  const [insertReady, setInsertReady] = useState(false);
  const [paused, setPaused] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Another tab is playing this game, so this one never boots. */
  const [openElsewhere, setOpenElsewhere] = useState(false);
  const [panel, setPanel] = useState<"account" | "controls" | "friends" | "link" | null>(null);
  const [link, setLink] = useState<LinkSession | null>(null);
  const [linkEmu, setLinkEmu] = useState<LinkEmulator | null>(null);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  const linkCanvas = useRef<HTMLCanvasElement>(null);
  /** Read by setRunning, which must never start the local game under a link. */
  const linkOn = useRef(false);
  linkOn.current = link !== null;
  const [menu, setMenu] = useState(false);
  const [gallery, setGallery] = useState(false);
  /** Frames kept for the pictures shown with saves. */
  const shots = useRef<ScreenKeeper | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [scale, setScale] = useState(3);
  const [dim, setDim] = useState(false);
  const [flash, setFlash] = useState<string | null>(null);
  const { cue, play: playMotionCue } = useMotionCue();
  const [announce, setAnnounce] = useState("");
  const title = gameName(prefs.shelf, session.rom.romHash) ?? displayName(session.rom);
  const platform = PLATFORMS[session.rom.platform];
  const { width: LCD_W, height: LCD_H } = platform.screen;
  const bindings = prefs.controls[platform.controls];
  const padBindings = prefs.padControls[platform.controls];

  // Show the full cartridge insertion over the LCD before starting the game.
  useEffect(() => {
    if (!insertReady) return;
    const reduced = prefs.reduceMotion || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setTimeout(() => setShowInsert(false), reduced ? 400 : MOTION_DURATION_MS["game-inserted"]);
    return () => window.clearTimeout(timer);
  }, [insertReady, prefs.reduceMotion]);

  // Boot: one emulator + one sync pipeline per session, after the insertion finishes.
  useEffect(() => {
    if (showInsert) return;
    let disposed = false;
    const unmounted = new AbortController();
    const emu = createEmulator(session.rom, canvas.current!);
    let saveSync: SaveSync | null = null;
    let lock: GameLock | null = null;
    let remember: (() => Promise<void>) | null = null;
    const keeper = new ScreenKeeper(emu);
    shots.current = keeper;

    (async () => {
      // One tab per game, or each tab's saves overwrite the other's.
      let held = await lockGame(session.rom.romHash);
      if (disposed) return held?.release();
      if (!held) {
        // Starts here once the other tab lets go (or this tab's last session finishes saving).
        setOpenElsewhere(true);
        held = await waitForGame(session.rom.romHash, unmounted.signal);
        if (disposed || !held) return held?.release();
        setOpenElsewhere(false);
      }
      lock = held;
      await emu.loadRom(session.romData);
      if (disposed) return;
      if (session.save) {
        try {
          emu.loadSram(new Uint8Array(session.save.sram));
        } catch (err) {
          console.warn("Ignoring incompatible save", err);
        }
      }
      // A save without a clock base (new game, or made before the clock was emulated) starts its clock now.
      const rtcBase = session.save?.rtcBase ?? Date.now();
      emu.setClock?.(rtcBase);
      // Carry on from where the game was left, unless the battery save has changed since.
      let resumed = false;
      if (emu.loadState) {
        const resume = await sramHashOf(emu.getSram())
          .then((sramHash) => resumeStateFor(session.rom.romHash, sramHash))
          .catch((err: unknown) => (console.warn("Could not look up where the game was left", err), null));
        if (disposed) return;
        try {
          if (resume) {
            emu.loadState(new Uint8Array(resume));
            resumed = true;
          }
        } catch (err) {
          console.warn("Could not carry on from where the game was left", err);
        }
      }
      remember = resumeKeeper(emu, session.rom.romHash);
      saveSync = new SaveSync(emu, session.rom, session.save, prefs.cloudSync, rtcBase, keeper);
      let previousSaveState = saveSync.getStatus().state;
      saveSync.subscribe((next) => {
        if (disposed) return;
        setStatus(next);
        // The cloud backup that follows is left to the status badge, so it never covers the game.
        if (next.state === "saved-local" || (next.state === "local-only" && previousSaveState === "local-only")) {
          playMotionCue("saved-on-device", { label: "SAVED", holdMs: SAVE_CUE_HOLD_MS, compact: true });
        }
        previousSaveState = next.state;
      });
      setStatus(saveSync.getStatus());
      if (session.push) saveSync.requestPush(session.push.force);
      emu.onError?.((err) => !disposed && setError(err.message));
      emu.start();
      keeper.start();
      saveSync.setPlaying(true);
      setEmulator(emu);
      setSync(saveSync);
      setKeepSpot(() => remember);
      if (resumed) playMotionCue("resume-game", RESUME_CUE);
    })().catch((err: unknown) => {
      if (disposed) return;
      console.error(err);
      setError(err instanceof Error ? err.message : "The emulator failed to start.");
    });

    return () => {
      disposed = true;
      unmounted.abort();
      keeper.stop();
      // Where the game was left. RetroArch only writes a snapshot while it runs, so the game is
      // silenced at once but paused only once that's taken.
      const leaving = remember?.().catch((err: unknown) => console.warn("Could not remember where the game was left", err));
      emu.setMuted(true);
      // Stop the game (it keeps running until destroy(), which waits for the upload below).
      // Pausing delivers the last SRAM write first, so the flush still captures it.
      const stopped = Promise.resolve(leaving).finally(() => emu.pause());
      // Capture the latest SRAM and the snapshot before the core goes away, then tear down.
      // The game stays locked until its last save is stored, so another tab can't boot an older one.
      const s = saveSync;
      const l = lock;
      void stopped.then(() => s?.flush()).finally(() => {
        s?.destroy();
        emu.destroy();
        l?.release();
      });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boot once per session after the insertion
  }, [session, showInsert]);

  // Games with a score in RAM (Tetris): follow it while playing and send the best to the leaderboard.
  useEffect(() => {
    const watcher = signedIn && emulator ? scoreWatcherFor(session.rom.gameId) : null;
    if (!emulator || !watcher) return;
    const { romHash, gameId } = session.rom;
    let reported = 0;
    const report = (keepalive = false) => {
      const best = watcher.best();
      if (best <= reported) return;
      reported = best;
      reportScore(romHash, watcher.board, best, gameId, keepalive).catch((err) => {
        reported = 0;
        console.warn("Could not send the score to the leaderboard", err);
      });
    };
    const sample = setInterval(() => emulator.running && watcher.sample(emulator), 500);
    const send = setInterval(report, 30_000);
    const onHide = () => document.hidden && report(true);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      clearInterval(sample);
      clearInterval(send);
      document.removeEventListener("visibilitychange", onHide);
      report(true);
    };
  }, [emulator, signedIn, session.rom]);

  // While linked, the controls drive the game on the link server instead.
  const playing = linkEmu ?? emulator;

  // A friend asking to link: the game pauses and asks (only when it could plug in right away, and once
  // nothing else is open over the game; the request waits on the server meanwhile).
  const [answered, setAnswered] = useState<string | null>(null);
  const incoming = linkRequests.incoming;
  const asked: IncomingLinkRequest | null =
    incoming &&
    incoming.id !== answered &&
    signedIn &&
    session.rom.platform === "gba" &&
    emulator &&
    sync &&
    !link &&
    !openElsewhere &&
    status.state !== "conflict" &&
    panel === null &&
    !menu &&
    !confirmReset &&
    !gallery
      ? incoming
      : null;

  // Keyboard and game controllers (Gamepad API). Neither reaches the game while anything is open over it:
  // controllers move around it instead (padNav.ts), or light up the Controls panel's drawing and get remapped.
  const overGame = panel !== null || menu || confirmReset || gallery || openElsewhere || status.state === "conflict" || asked !== null;
  // Re-bound whenever the player remaps keys.
  useEffect(() => (playing && !overGame ? bindKeyboard(playing, bindings) : undefined), [playing, overGame, bindings]);
  useEffect(
    () => (playing && !overGame ? bindGamepads(playing, padBindings) : undefined),
    [playing, overGame, padBindings],
  );

  // The controller's menu button opens the menu over the game, and closes it again.
  const onMenuButton = useRef(() => {});
  onMenuButton.current = () => {
    if (menu) return setMenu(false);
    if (overGame) return;
    // Show where the focus is straight away, as a controller press in a menu would.
    document.documentElement.dataset.input = "pad";
    setMenu(true);
  };
  useEffect(() => {
    // A press already held when this starts doesn't count.
    let wasDown = true;
    return pollGamepads((pads) => {
      const down = menuHeld(pads, padBindings);
      if (down && !wasDown) onMenuButton.current();
      wasDown = down;
    });
  }, [padBindings]);

  // Playing with a controller hides the touch gamepad (phones held sideways; styles.css) until
  // the screen is touched or the last controller goes away. Waits for a press, not a connection:
  // a paired controller can sit asleep in a bag.
  const [padPlaying, setPadPlaying] = useState(false);
  useEffect(() => {
    if (!prefs.hideTouchWithPad) return;
    if (!padPlaying) return pollGamepads((pads) => padsInUse(pads) && setPadPlaying(true));
    const onTouch = (e: PointerEvent) => e.pointerType === "touch" && setPadPlaying(false);
    const onDisconnect = () => !navigator.getGamepads().some((pad) => pad?.connected) && setPadPlaying(false);
    window.addEventListener("pointerdown", onTouch, true);
    window.addEventListener("gamepaddisconnected", onDisconnect);
    return () => {
      window.removeEventListener("pointerdown", onTouch, true);
      window.removeEventListener("gamepaddisconnected", onDisconnect);
    };
  }, [prefs.hideTouchWithPad, padPlaying]);

  // Mirror preferences into the running emulator / sync loop.
  useEffect(() => {
    playing?.setVolume(prefs.volume);
    playing?.setMuted(prefs.muted);
  }, [playing, prefs.volume, prefs.muted]);
  useEffect(() => sync?.setCloudEnabled(prefs.cloudSync), [sync, prefs.cloudSync]);

  // Fill the space (times the "Screen size" setting), rounded down to whole device pixels
  // so the LCD's edges stay sharp. On 2x+ screens the LCD can be any width (a game pixel
  // spanning 4 or 5 device pixels isn't visible there); on 1x screens every game pixel
  // gets the same whole number of device pixels.
  useEffect(() => {
    const el = stage.current;
    if (!el) return;
    const fit = () => {
      const css = getComputedStyle(el);
      const chromeX = parseFloat(css.getPropertyValue("--chrome-x")) || 0;
      const chromeY = parseFloat(css.getPropertyValue("--chrome-y")) || 0;
      const w = el.clientWidth - chromeX;
      const h = el.clientHeight - chromeY;
      const dpr = window.devicePixelRatio || 1;
      const step = dpr >= 2 ? dpr * LCD_W : dpr;
      setScale(Math.max(1, Math.floor(Math.min(w / LCD_W, h / LCD_H) * prefs.screenSize * step) / step));
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // iOS Safari can skip the stage's last resize when the phone is rotated, leaving the
    // portrait size in landscape; fit again once the rotated layout has settled.
    let frame = 0;
    const refit = () => (cancelAnimationFrame(frame), (frame = requestAnimationFrame(fit)));
    window.addEventListener("resize", refit);
    window.addEventListener("orientationchange", refit);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", refit);
      window.removeEventListener("orientationchange", refit);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the LCD size is fixed per session
  }, [prefs.screenSize]);

  // Screen readers hear sync changes (state changes only, not every timestamp).
  const statusKind = describeStatus(status).label;
  useEffect(() => {
    const d = describeStatus(status);
    setAnnounce(`Save ${d.label.toLowerCase()}. ${d.detail}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- announce on label change only
  }, [statusKind]);

  // A save conflict freezes the game until the player picks a save (see ConflictPause).
  const inConflict = status.state === "conflict";
  const [conflictPause] = useState(() => new ConflictPause());

  const setRunning = useCallback(
    (run: boolean) => {
      if (!emulator) return;
      if (run && !conflictPause.mayRun()) return;
      // The game is on the link server; this device's copy stays paused until the cable is pulled.
      if (run && linkOn.current) return;
      if (run) emulator.start();
      else emulator.pause();
      sync?.setPlaying(run);
      setPaused(!run);
    },
    [emulator, sync, conflictPause],
  );

  useEffect(() => {
    const action = conflictPause.update(inConflict, emulator?.running ?? false);
    if (emulator && action) setRunning(action === "resume");
  }, [inConflict, emulator, setRunning, conflictPause]);

  // Pause when the tab is hidden and flush saves; resume on return.
  useEffect(() => {
    if (!emulator || !sync) return;
    let autoPaused = false;
    const remember = () =>
      void keepSpot?.().catch((err: unknown) => console.warn("Could not remember where the game was left", err));
    const onVisibility = () => {
      if (document.hidden) {
        remember();
        void sync.flush();
        if (emulator.running) {
          autoPaused = true;
          setRunning(false);
        }
      } else if (autoPaused) {
        autoPaused = false;
        setRunning(true);
      }
    };
    const onPageHide = () => {
      remember();
      void sync.flush();
    };
    const snapshots = setInterval(() => emulator.running && remember(), RESUME_SNAPSHOT_MS);
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      clearInterval(snapshots);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [emulator, sync, keepSpot, setRunning]);

  // Toolbar dims while you play and comes back on mouse move or tap.
  const dimTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const wake = useCallback(() => {
    setDim(false);
    clearTimeout(dimTimer.current);
    dimTimer.current = setTimeout(() => setDim(true), DIM_AFTER_MS);
  }, []);
  useEffect(() => {
    wake();
    return () => clearTimeout(dimTimer.current);
  }, [wake]);

  const togglePause = () => {
    setRunning(paused);
    if (paused) playMotionCue("resume-game", RESUME_CUE);
    setAnnounce(paused ? "Resumed" : "Paused");
  };

  const openReset = () => {
    setConfirmReset(true);
    setTimeout(() => document.getElementById("reset-cancel")?.focus(), 0);
  };

  const doReset = () => {
    setConfirmReset(false);
    setMenu(false);
    if (linkEmu) {
      // Linked: powers the GBA on the link server off and on, the cable still in.
      linkEmu.reset();
    } else {
      emulator?.reset();
      shots.current?.clear();
      if (paused) setRunning(true);
    }
    setFlash("RESET");
    setAnnounce("Game reset");
    setTimeout(() => setFlash(null), 700);
  };

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void root.current?.requestFullscreen?.().catch(() => {});
  };

  const downloadSave = () => {
    const sram = emulator?.getSram();
    if (sram) downloadBytes(sram, `${session.rom.gameId}.sav`);
  };

  const resolveConflict = async (choice: "local" | "cloud", backup: boolean) => {
    if (!sync || !emulator) return;
    if (choice === "local") {
      if (backup) {
        const cloud = await fetchCloudSave(session.rom.romHash).catch(() => null);
        if (cloud) downloadBytes(cloud.sram, backupName(session.rom.gameId, "cloud"));
      }
      return sync.keepLocal();
    }
    if (backup) {
      const sram = emulator.getSram();
      if (sram) downloadBytes(sram, backupName(session.rom.gameId, "device"));
    }
    const sram = await sync.takeCloud();
    if (sram) {
      emulator.loadSram(sram);
      emulator.setClock?.(sync.getRtcBase());
      emulator.reset();
      shots.current?.clear();
    }
  };

  /** Why going back to a previous save can't happen right now, if it can't. */
  const restoreBlocked =
    status.state === "conflict"
      ? "Choose between the two saves first."
      : status.state === "offline"
        ? "Can’t reach the cloud right now. Previous saves can be restored once it’s back."
        : null;

  /**
   * Go back to a previous save: the current one is uploaded first (so it's kept with
   * the others), the cloud switches to the one picked, and the game restarts from it.
   */
  const restoreSave = async (version: SaveVersion) => {
    if (!sync || !emulator) throw new Error("The game hasn’t started yet.");
    const wasRunning = emulator.running;
    setRunning(false);
    try {
      const sram = await sync.restore(version.revision);
      emulator.loadSram(sram);
      emulator.setClock?.(sync.getRtcBase());
      emulator.reset();
      shots.current?.clear();
      setFlash("RESTORED");
      setAnnounce("Previous save restored");
      setTimeout(() => setFlash(null), 900);
    } finally {
      if (wasRunning) setRunning(true);
    }
  };

  /** Identity changed in-game (signed in or out): save, drop sync state and re-run the launch flow. */
  const switchIdentity = async (change: () => Promise<void> | void) => {
    await sync?.flush();
    sync?.destroy();
    await change();
    await clearCloudSyncState();
    resetCloudRomsChoice();
    window.location.reload();
  };

  /**
   * What a link left: keep its save, and carry on from where the link left
   * the game (or restart from the save, if the link server had no snapshot).
   * Returns false if there was nothing to take: the game then carries on from
   * where it was paused, like pulling a real cable after doing nothing.
   */
  const applyLinkSave = async ({ sram, state }: LinkSave): Promise<boolean> => {
    if (!emulator || !sync) return false;
    const current = emulator.getSram();
    const newSave = sram && !(current && current.length === sram.length && current.every((byte, i) => byte === sram[i]));
    if (!newSave && !state) return false;
    if (newSave) {
      await sync.adopt(sram);
      emulator.loadSram(sram);
      emulator.setClock?.(sync.getRtcBase());
    }
    if (state) {
      try {
        emulator.loadState?.(state);
      } catch (err) {
        console.warn("Could not carry on from where the link left the game", err);
      }
    }
    emulator.reset();
    shots.current?.clear();
    return true;
  };

  /** Back to playing on this device, with whatever the link left. */
  const endLink = (note: string | null) => {
    setLink(null);
    setLinkNote(note);
    linkOn.current = false;
    setRunning(true);
  };

  /** Picks up this player's save once a link has ended (by the friend, or timed out). */
  const collectLinkSave = async (friend: Profile): Promise<string | null> => {
    const saved = await takeLinkSave(friend.friendCode);
    if (!saved) return "The link ended.";
    if (saved.romHash !== session.rom.romHash) return "The link ended. Your save from it is waiting in the game you played.";
    return (await applyLinkSave(saved)) ? "The link ended. Your game carries on from where the link left it." : "The link ended.";
  };

  /**
   * `ask`: also ask the friend to plug in (not when they're already waiting for you).
   * True if plugged in (waiting or linked), false if not (endLink has said why).
   */
  const plug = async (friend: Profile, ask: boolean): Promise<boolean> => {
    if (!emulator || !sync || link) return false;
    unlockLinkAudio();
    setPanel(null);
    setLinkNote(null);
    setLink({ friend, phase: "plugging" });
    linkOn.current = true;
    friendIn.current = false;
    const wasRunning = emulator.running;
    // The link carries on from where the game is, not from power-on. Taken before pausing:
    // RetroArch only writes a snapshot while the game runs. Without one the link boots the save.
    let state = wasRunning
      ? ((await emulator.coreState?.().catch((err: unknown) => (console.warn("Could not take a snapshot for the link", err), null))) ?? null)
      : null;
    if (wasRunning) emulator.pause();
    sync.setPlaying(false);
    setPaused(true);
    let collected = false;
    try {
      // The link starts from the save as it is now, so it goes to the cloud first.
      await sync.flush({ keepalive: false });
      let status: PlugResponse;
      try {
        status = await plugIn(friend.friendCode, session.rom.romHash, emulator.getSram(), state, ask);
      } catch (err) {
        if (!(err instanceof LinkError && err.code === "collect_save_first")) throw err;
        // A save from the last link with this friend: take it (it's newer), then plug in with it,
        // from where that link left the game.
        const saved = await takeLinkSave(friend.friendCode);
        if (saved && saved.romHash !== session.rom.romHash) throw err;
        collected = saved !== null;
        if (saved && (await applyLinkSave(saved))) state = saved.state;
        status = await plugIn(friend.friendCode, session.rom.romHash, emulator.getSram(), state, ask);
      }
      if (status.state === "failed") {
        await unplug(friend.friendCode).catch(() => null);
        endLink(linkErrorMessage(status.error));
        return false;
      }
      setLink({
        friend,
        phase: status.state === "linked" ? "linked" : "waiting",
        ...(status.requestId ? { request: { id: status.requestId, askedAt: Date.now() } } : {}),
      });
      return true;
    } catch (err) {
      // Linking again can be refused (the friend left), but the save from last time is here now.
      endLink(collected ? `Your save from your last link was picked up. ${linkErrorMessage(err)}` : linkErrorMessage(err));
      return false;
    }
  };

  /** Pulls the cable (or stops waiting): ends the link for both. `note`: what to say if it wasn't linked. */
  const unplugLink = async (note: string | null = null) => {
    if (!link || link.phase === "unplugging" || link.phase === "plugging") return;
    const { friend } = link;
    setLink({ friend, phase: "unplugging" });
    try {
      const { save, lost } = await unplug(friend.friendCode);
      if (save && save.romHash === session.rom.romHash) {
        return endLink((await applyLinkSave(save)) ? "Unplugged. Your game carries on from where the link left it." : "Unplugged.");
      }
      endLink(lost ? "Unplugged. The link’s save couldn’t be recovered, so your save from before is kept." : link.phase === "linked" ? "Unplugged." : note);
    } catch (err) {
      // Still linked as far as we know; stay put so the player can try again.
      setLink(link);
      setLinkNote(linkErrorMessage(err));
    }
  };

  // Follow the link while waiting for the friend or linked: start showing it once both are in,
  // and come back to this device's game when it ends (the friend unplugged, it failed or timed out).
  const linkPhase = link?.phase;
  const linkFriend = link?.friend;
  const previousLinkPhase = useRef<LinkSession["phase"] | null>(null);
  /** The friend is plugged in too, as the link poll last saw it (so a link starting isn't taken for a lost request). */
  const friendIn = useRef(false);
  useEffect(() => {
    if (linkPhase === "linked" && previousLinkPhase.current !== "linked") playMotionCue("link-connected");
    previousLinkPhase.current = linkPhase ?? null;
  }, [linkPhase, playMotionCue]);
  useEffect(() => {
    if (!linkFriend || (linkPhase !== "waiting" && linkPhase !== "linked")) return;
    let stopped = false;
    const check = async () => {
      let status: LinkStatus;
      try {
        status = await fetchLinkStatus(linkFriend.friendCode);
      } catch {
        return; // A blip; try again next time.
      }
      if (stopped) return;
      friendIn.current = status.friendPluggedIn;
      if (status.state === "linked") {
        if (linkPhase === "waiting") setLink({ friend: linkFriend, phase: "linked" });
        return;
      }
      if (status.state === "waiting" || status.state === "starting" || status.state === "ending") return;
      stopped = true;
      if (status.state === "failed") {
        await unplug(linkFriend.friendCode).catch(() => null);
        return endLink(linkErrorMessage(status.error));
      }
      if (linkPhase === "waiting") return endLink(`${linkFriend.name} didn’t plug in, so the cable was put away.`);
      endLink(await collectLinkSave(linkFriend).catch((err: unknown) => linkErrorMessage(err)));
    };
    const timer = setInterval(() => void check(), LINK_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the link's phase and friend only
  }, [linkPhase, linkFriend]);

  // Asked the friend: their answer, or why they can't, comes with this tab's own heartbeat (not the link poll).
  // Anything but a yes unplugs. A yes removes the request, and the poll above sees the link start.
  const outgoing = linkRequests.outgoing;
  const linkRequest = link?.request;
  useEffect(() => {
    if (linkPhase !== "waiting" || !linkFriend || !linkRequest || outgoing?.id !== linkRequest.id) return;
    // The friend already plugged in (accepted just as it ended): the link is starting, leave it be.
    if (outgoing.state !== "pending" && !friendIn.current) void unplugLink(requestEndNote(linkFriend.name, outgoing));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- acts on each heartbeat's answer
  }, [outgoing, linkPhase, linkFriend, linkRequest]);
  // No word on it long after it would have timed out (the server restarted and lost it, or heartbeats
  // keep failing): nobody can answer it any more.
  const latestUnplug = useRef(unplugLink);
  latestUnplug.current = unplugLink;
  useEffect(() => {
    if (linkPhase !== "waiting" || !linkFriend || !linkRequest) return;
    const wait = linkRequest.askedAt + LINK_REQUEST_TIMEOUT_MS + LOST_REQUEST_GRACE_MS - Date.now();
    const timer = setTimeout(() => {
      if (!friendIn.current) void latestUnplug.current(`${linkFriend.name} didn’t answer.`);
    }, Math.max(0, wait));
    return () => clearTimeout(timer);
  }, [linkPhase, linkFriend, linkRequest]);

  // While a friend's request is up, the game waits for the answer. Accepting starts it again first,
  // so the link carries on from where the game is (a snapshot is only taken while it runs).
  const askedId = asked?.id ?? null;
  const pausedForRequest = useRef(false);
  /** Stops waiting for the tab to come back to resume the game (see below). */
  const resumeOnReturn = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!askedId || !emulator) return;
    // Still owed a resume from the last request: this one takes it over.
    const owed = resumeOnReturn.current !== null;
    resumeOnReturn.current?.();
    pausedForRequest.current = emulator.running || owed;
    if (emulator.running) setRunning(false);
    return () => {
      const resume = pausedForRequest.current && !linkOn.current;
      pausedForRequest.current = false;
      if (!resume) return;
      if (!document.hidden) return setRunning(true);
      // Hidden (which ends the request): it carries on once the player is back, not in the background.
      const onVisibility = () => {
        if (document.hidden) return;
        stop();
        if (!linkOn.current) setRunning(true);
      };
      const stop = () => {
        document.removeEventListener("visibilitychange", onVisibility);
        resumeOnReturn.current = null;
      };
      document.addEventListener("visibilitychange", onVisibility);
      resumeOnReturn.current = stop;
    };
  }, [askedId, emulator, setRunning]);
  // Declared after the effect above, so its clean-up runs after that one's on unmount.
  useEffect(() => () => resumeOnReturn.current?.(), []);

  const acceptRequest = (request: IncomingLinkRequest) => {
    setAnswered(request.id);
    if (pausedForRequest.current) {
      pausedForRequest.current = false;
      setRunning(true);
    }
    // The friend is plugged in and waiting: this links the two. If it can't, say no to the
    // request, so the friend hears now rather than when it times out.
    void plug(request.from, false).then((plugged) => {
      if (!plugged) declineLinkRequest(request.id).catch(() => null);
    });
  };

  const declineRequest = (request: IncomingLinkRequest) => {
    setAnswered(request.id);
    declineLinkRequest(request.id).catch((err: unknown) => console.warn("Could not say no to the link request", err));
  };

  // The streamed screen, while linked.
  useEffect(() => {
    if (linkPhase !== "linked" || !linkFriend || !linkCanvas.current) return;
    const emu = new LinkEmulator(linkCanvas.current, linkSocketUrl(linkFriend.friendCode));
    setLinkEmu(emu);
    return () => {
      emu.destroy();
      setLinkEmu(null);
    };
  }, [linkPhase, linkFriend]);

  const canLink = signedIn && session.rom.platform === "gba";
  const localSave = sync?.getLocal() ?? session.save;
  const muted = prefs.muted || prefs.volume === 0;
  const overlayOpen = panel !== null || menu || confirmReset || gallery;

  const tools: { icon: IconName; label: string; onClick: () => void; pressed?: boolean; disabled?: boolean }[] = [
    { icon: paused ? "play" : "pause", label: paused ? "Resume" : "Pause", onClick: togglePause, disabled: !emulator || !!link },
    { icon: "sync", label: "Sync now", onClick: () => void sync?.flush(), disabled: !sync || !prefs.cloudSync || !!link },
    { icon: "reset", label: "Reset", onClick: openReset, disabled: !emulator || (!!link && !linkEmu) },
  ];

  const firstTool = tools.findIndex((t) => !t.disabled);

  return (
    <div
      className={`game${dim && !paused && !overlayOpen ? " idle" : ""}`}
      ref={root}
      onMouseMove={wake}
      onPointerDown={wake}
      style={{ "--scale": scale, "--lcd-w": LCD_W, "--lcd-h": LCD_H } as CSSProperties}
    >
      <header className="game-bar">
        <Brand />
        <span className="game-bar-title px">{title}</span>
        <div className="game-bar-end">
          <SyncBadge status={status} onClick={() => setPanel("account")} />
          <button type="button" className="ibtn menu-btn" onClick={() => setMenu(true)} aria-label="Menu" aria-haspopup="dialog">
            <Icon name="menu" size={20} />
          </button>
          <button type="button" className="link on-dark eject" onClick={onEject}>
            Change game
          </button>
        </div>
      </header>

      <div className="stage" ref={stage}>
        <section className="shell plastic" aria-label="Handheld">
          <div className="shell-top" aria-hidden>
            <Ridges />
            <Ridges />
          </div>
          <div className="bezel">
            <span className="power" data-on={!paused && !error} aria-hidden>
              <span className="led" />
              <span className="px">PWR</span>
            </span>
            <div className="lcd">
              <canvas ref={canvas} width={LCD_W} height={LCD_H} role="img" aria-label={`${title} screen`} />
              <canvas
                ref={linkCanvas}
                className="link-screen"
                width={LCD_W}
                height={LCD_H}
                hidden={link?.phase !== "linked"}
                role="img"
                aria-label={`${title} screen, linked with ${link?.friend.name ?? "a friend"}`}
              />
              {link && link.phase !== "linked" && (
                <div className="lcd-overlay" role="status">
                  {link.phase === "waiting" && (
                    <MotionArt name="waiting-for-friend" reduceMotion={prefs.reduceMotion} className="waiting-art" />
                  )}
                  <span className="px">
                    {link.phase === "plugging" ? "PLUGGING IN…" : link.phase === "unplugging" ? "UNPLUGGING…" : `WAITING FOR ${link.friend.name.toUpperCase()}`}
                  </span>
                  {link.phase === "waiting" && (
                    <>
                      <small>
                        {link.request
                          ? `Asked ${link.friend.name} to link. Waiting for them to accept.`
                          : `Ask ${link.friend.name} to plug in with you: Link cable, then your name.`}
                      </small>
                      <button type="button" className="btn small" onClick={() => void unplugLink()}>
                        Cancel
                      </button>
                    </>
                  )}
                </div>
              )}
              {paused && !link && !error && !flash && (
                <button type="button" className="lcd-overlay" onClick={togglePause}>
                  <MotionArt name="game-paused" reduceMotion={prefs.reduceMotion} className="pause-art" />
                  <span className="px">PAUSED</span>
                  <small className="px">PRESS TO RESUME</small>
                </button>
              )}
              {flash && (
                <div className="lcd-overlay" aria-hidden>
                  <span className="px">{flash}</span>
                </div>
              )}
              {error && (
                <div className="lcd-overlay error-overlay" role="alert">
                  <span className="px">ERROR</span>
                  <small>{error}</small>
                </div>
              )}
              {showInsert && (
                <div className="lcd-motion-overlay" role="status">
                  <MotionArt name="game-inserted" reduceMotion={prefs.reduceMotion} onReady={() => setInsertReady(true)} />
                  <span className="px">INSERTING GAME…</span>
                </div>
              )}
              <MotionCue cue={cue} reduceMotion={prefs.reduceMotion} />
            </div>
          </div>
          <div className="shell-foot">
            <span className="px shell-title">{title}</span>
            <span className="speaker" aria-hidden>
              <span />
              <span />
              <span />
              <span />
              <span />
            </span>
          </div>
        </section>
      </div>

      <TouchControls
        emulator={playing}
        platform={session.rom.platform}
        haptics={prefs.haptics}
        hidden={prefs.hideTouchWithPad && padPlaying}
      />

      <div className="toolbar-wrap">
        <div className="toolbar plastic" role="toolbar" aria-label="Game controls">
          {tools.map((t) => (
            <button
              key={t.label}
              type="button"
              className={`ibtn tip${t.label === "Reset" && confirmReset ? " on" : ""}`}
              data-tip={t.label}
              aria-label={t.label}
              onClick={t.onClick}
              disabled={t.disabled}
            >
              <Icon name={t.icon} />
            </button>
          ))}
          <span className="sep" aria-hidden />
          <button
            type="button"
            className="ibtn tip"
            data-tip={muted ? "Unmute" : "Mute"}
            aria-label="Mute"
            aria-pressed={prefs.muted}
            onClick={() => onPrefs({ muted: !prefs.muted })}
          >
            <Icon name={muted ? "soundOff" : "soundOn"} />
          </button>
          <VolumeSlider prefs={prefs} onPrefs={onPrefs} />
          <span className="sep" aria-hidden />
          {CAN_FULLSCREEN && (
            <button type="button" className="ibtn tip" data-tip="Fullscreen" aria-label="Fullscreen" onClick={toggleFullscreen}>
              <Icon name="fullscreen" />
            </button>
          )}
          <button
            type="button"
            className="ibtn tip"
            data-tip="Previous saves"
            aria-label="Previous saves"
            aria-haspopup="dialog"
            disabled={!sync}
            onClick={() => setGallery(true)}
          >
            <Icon name="clock" />
          </button>
          {canLink && (
            <button
              type="button"
              className={`ibtn tip${link ? " on" : ""}`}
              data-tip={link?.phase === "linked" ? "Unplug" : "Link cable"}
              aria-label={link?.phase === "linked" ? `Unplug the link cable from ${link.friend.name}` : "Link cable"}
              aria-pressed={link !== null}
              aria-haspopup={link ? undefined : "dialog"}
              disabled={link?.phase === "plugging" || link?.phase === "unplugging"}
              onClick={() => (link ? void unplugLink() : setPanel("link"))}
            >
              <Icon name="link" />
            </button>
          )}
          <button type="button" className="ibtn tip" data-tip="Controls" aria-label="Controls" onClick={() => setPanel("controls")}>
            <Icon name="gamepad" size={22} />
          </button>
          {signedIn && (
            <button type="button" className="ibtn tip" data-tip="Leaderboard" aria-label="Friends and leaderboard" onClick={() => setPanel("friends")}>
              <Icon name="trophy" />
            </button>
          )}
          <button type="button" className="ibtn tip" data-tip="Account" aria-label="Account and saves" onClick={() => setPanel("account")}>
            <Icon name="user" />
          </button>
        </div>
        {confirmReset && !menu && (
          <ResetConfirm title={title} onCancel={() => setConfirmReset(false)} onReset={doReset} className="popover" />
        )}
      </div>

      {linkNote && (
        <p className="link-note" role="status">
          {linkNote}{" "}
          <button type="button" className="link on-dark" onClick={() => setLinkNote(null)}>
            OK
          </button>
        </p>
      )}

      <KeysHint platform={session.rom.platform} bindings={bindings} onEdit={() => setPanel("controls")} />

      {menu && (
        <MenuSheet onClose={() => setMenu(false)}>
          {confirmReset ? (
            <ResetConfirm title={title} onCancel={() => setConfirmReset(false)} onReset={doReset} />
          ) : (
            <>
              <div className="tiles">
                {tools.map((t, i) => (
                  <button
                    key={t.label}
                    type="button"
                    className="tile"
                    // Opens on the first tile that can be used.
                    autoFocus={i === firstTool}
                    disabled={t.disabled}
                    onClick={() => {
                      t.onClick();
                      if (t.label !== "Reset") setMenu(false);
                    }}
                  >
                    <Icon name={t.icon} size={22} /> {t.label}
                  </button>
                ))}
                <button type="button" className="tile" autoFocus={firstTool < 0} onClick={() => onPrefs({ muted: !prefs.muted })}>
                  <Icon name={muted ? "soundOff" : "soundOn"} size={22} /> {prefs.muted ? "Unmute" : "Mute"}
                </button>
                {CAN_FULLSCREEN && (
                  <button type="button" className="tile" onClick={toggleFullscreen}>
                    <Icon name="fullscreen" size={22} /> Fullscreen
                  </button>
                )}
                <button
                  type="button"
                  className="tile"
                  disabled={!sync}
                  onClick={() => (setMenu(false), setGallery(true))}
                >
                  <Icon name="clock" size={22} /> Previous saves
                </button>
                {canLink && (
                  <button
                    type="button"
                    className="tile"
                    disabled={link?.phase === "plugging" || link?.phase === "unplugging"}
                    onClick={() => (setMenu(false), link ? void unplugLink() : setPanel("link"))}
                  >
                    <Icon name="link" size={22} /> {link?.phase === "linked" ? "Unplug" : link ? "Stop waiting" : "Link cable"}
                  </button>
                )}
                <button type="button" className="tile" onClick={() => (setMenu(false), setPanel("controls"))}>
                  <Icon name="gamepad" size={24} /> Controls
                </button>
                {signedIn && (
                  <button type="button" className="tile" onClick={() => (setMenu(false), setPanel("friends"))}>
                    <Icon name="trophy" size={22} /> Leaderboard
                  </button>
                )}
                <button type="button" className="tile" onClick={() => (setMenu(false), setPanel("account"))}>
                  <Icon name="user" size={22} /> Account
                </button>
                <button type="button" className="tile" onClick={onEject}>
                  <Icon name="eject" size={22} /> Games
                </button>
              </div>
              <div className="sheet-rows">
                <div className="sheet-row">
                  <label htmlFor="menu-volume">Volume</label>
                  <VolumeSlider prefs={prefs} onPrefs={onPrefs} id="menu-volume" />
                </div>
                <div className="sheet-row">
                  <label htmlFor="menu-screen-size">Screen size</label>
                  <ScreenSizeSlider prefs={prefs} onPrefs={onPrefs} id="menu-screen-size" />
                </div>
                <label className="sheet-row">
                  Vibrate on press
                  <input
                    className="switch"
                    type="checkbox"
                    role="switch"
                    checked={prefs.haptics}
                    onChange={(e) => onPrefs({ haptics: e.target.checked })}
                  />
                </label>
              </div>
            </>
          )}
        </MenuSheet>
      )}

      {panel === "controls" && (
        <ControlsPanel
          bindings={prefs.controls}
          padBindings={prefs.padControls}
          platform={session.rom.platform}
          signedIn={signedIn}
          onChange={(controls) => onPrefs({ controls })}
          onPadChange={(padControls) => onPrefs({ padControls })}
          onClose={() => setPanel(null)}
        />
      )}

      {panel === "friends" && <FriendsPanel current={{ romHash: session.rom.romHash }} reduceMotion={prefs.reduceMotion} onClose={() => setPanel(null)} />}

      {panel === "link" && <LinkPanel romHash={session.rom.romHash} onPlug={(friend, ask) => void plug(friend, ask)} onClose={() => setPanel(null)} />}

      {panel === "account" && (
        <CloudPanel
          prefs={prefs}
          onPrefs={onPrefs}
          onSignedIn={() => switchIdentity(resetPlayerKey)}
          onSignOut={(everywhere) =>
            switchIdentity(async () => {
              await signOut(everywhere);
              // After the reload, the welcome screen: sign in again or carry on without an account.
              savePreferences({ ...loadPreferences(), skipSignIn: false });
            })
          }
          onBeforeRestore={async () => {
            await sync?.flush();
            sync?.destroy();
          }}
          current={{ romHash: session.rom.romHash, status, onDownload: downloadSave, onRestore: restoreSave, restoreBlocked }}
          onClose={() => setPanel(null)}
        />
      )}

      {gallery && (
        <SaveGallery
          romHash={session.rom.romHash}
          title={title}
          cloudSync={prefs.cloudSync}
          onRestore={restoreSave}
          restoreBlocked={restoreBlocked}
          onClose={() => setGallery(false)}
        />
      )}

      {openElsewhere && (
        <Modal labelledBy="open-elsewhere-title" role="alertdialog">
          <h2 id="open-elsewhere-title">{title} is open in another tab</h2>
          <p className="muted">
            Play it in one tab at a time, so neither overwrites the other’s save. Close it in the other tab and it starts
            here.
          </p>
          <div className="dialog-foot">
            <button type="button" className="btn small primary" onClick={onEject} autoFocus>
              Back to games
            </button>
          </div>
        </Modal>
      )}

      {asked && (
        // B on a controller says no, like going back (padNav.ts sends Escape); A picks Accept, focused first.
        <Modal labelledBy="link-request-title" onClose={() => declineRequest(asked)}>
          <h2 id="link-request-title">
            {asked.from.name} wants to link in {asked.gameName}
          </h2>
          <p className="muted">
            Accept and your games are joined by the link cable, to trade and battle. Your game is paused until you answer.
          </p>
          <div className="dialog-foot">
            <button type="button" className="btn small" onClick={() => declineRequest(asked)}>
              Decline
            </button>
            <button type="button" className="btn small primary" onClick={() => acceptRequest(asked)} autoFocus>
              Accept
            </button>
          </div>
        </Modal>
      )}

      {status.state === "conflict" && (
        <SaveChoice
          inGame
          title={title}
          local={{ updatedAt: localSave?.updatedAt ?? Date.now(), playTime: localSave?.playTime ?? 0 }}
          cloud={status.cloud}
          recommended={status.cloud.updatedAt > (localSave?.updatedAt ?? 0) ? "cloud" : "local"}
          onChoose={(c, backup) => resolveConflict(c, backup)}
        />
      )}

      <p className="sr-only" aria-live="polite">
        {announce}
      </p>
    </div>
  );
}

/** What the asking player is told when their link request ends without a yes. */
function requestEndNote(name: string, request: OutgoingLinkRequest): string {
  switch (request.state) {
    case "declined":
      return `${name} said no.`;
    case "timed_out":
    case "pending":
      return `${name} didn’t answer.`;
    case "cancelled":
      return "The link request was cancelled.";
    case "unavailable":
      switch (request.reason) {
        case "offline":
          return `${name} went offline.`;
        case "not_in_game":
          return `${name} isn’t in a game that links with yours.`;
        case "hidden":
          return `${name} isn’t looking at the game.`;
        case "linked":
          return `${name} is already linked with someone else.`;
      }
  }
}

function VolumeSlider({ prefs, onPrefs, id }: { prefs: Preferences; onPrefs: (patch: Partial<Preferences>) => void; id?: string }) {
  const value = prefs.muted ? 0 : prefs.volume;
  return (
    <input
      id={id}
      className="volume"
      type="range"
      min={0}
      max={1}
      step={0.05}
      value={value}
      onChange={(e) => onPrefs({ volume: Number(e.target.value), muted: false })}
      aria-label={id ? undefined : "Volume"}
      aria-valuetext={prefs.muted ? "Muted" : `${Math.round(value * 100)} percent`}
    />
  );
}

/**
 * The phone menu sheet. It's conditional, so the dialog hooks live here and mount with it. The X,
 * the backdrop and Escape slide it out; tiles that go elsewhere close it at once (the parent unmounts it).
 */
function MenuSheet({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const sheet = useRef<HTMLDivElement>(null);
  const { closing, close } = useExit(onClose);
  // Only a press that started on the backdrop closes it, not a drag that ends there.
  const pressedBackdrop = useRef(false);
  useDialog(sheet, close);
  return (
    <div
      className={`backdrop sheet-backdrop${closing ? " closing" : ""}`}
      onPointerDown={(e) => {
        pressedBackdrop.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pressedBackdrop.current && e.target === e.currentTarget) close();
        pressedBackdrop.current = false;
      }}
    >
      <div
        ref={sheet}
        className="sheet plastic"
        role="dialog"
        aria-modal="true"
        aria-labelledby="menu-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="side-head">
          <h2 id="menu-title" className="px">
            MENU
          </h2>
          <button type="button" className="ibtn" onClick={close} aria-label="Close menu">
            <Icon name="close" size={18} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

function ResetConfirm({
  title,
  onCancel,
  onReset,
  className = "",
}: {
  title: string;
  onCancel: () => void;
  onReset: () => void;
  className?: string;
}) {
  return (
    <div
      className={`reset-confirm plastic enter ${className}`}
      role="alertdialog"
      aria-labelledby="reset-title"
      aria-describedby="reset-desc"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        // Cancel only the prompt, not the menu or dialog around it.
        e.stopPropagation();
        onCancel();
      }}
    >
      <h2 id="reset-title">Reset {title}?</h2>
      <p id="reset-desc">Progress since your last in-game save will be lost. Your saved game isn’t touched.</p>
      <div className="row end">
        <button id="reset-cancel" type="button" className="btn small" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn small primary" onClick={onReset}>
          Reset
        </button>
      </div>
    </div>
  );
}

function KeysHint({ platform, bindings, onEdit }: { platform: PlatformId; bindings: KeyBindings; onEdit: () => void }) {
  const first = (codes: string[] = []) => (codes[0] ? keyLabel(codes[0]) : "none");
  const dpad = ["up", "down", "left", "right"] as const;
  const arrows = dpad.every((d) => bindings[d]?.[0] === `Arrow${d[0]!.toUpperCase()}${d.slice(1)}`);
  const buttons = PLATFORMS[platform].buttons.filter((b) => !(dpad as readonly string[]).includes(b));
  return (
    <p className="keys-hint">
      {arrows ? "Arrows move" : dpad.map((d) => <kbd key={d}>{first(bindings[d])}</kbd>)}
      {buttons.map((b) => (
        <Fragment key={b}>
          {" · "}
          <kbd>{first(bindings[b])}</kbd> {buttonLabel(platform, b)}
        </Fragment>
      ))}
      <button type="button" className="link on-dark" onClick={onEdit}>
        Change
      </button>
    </p>
  );
}
