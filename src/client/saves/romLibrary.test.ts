import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudRomMeta, ListRomsResponse } from "../../shared/api";
import { CloudRomError, uploadCloudRom } from "./cloudApi";
import { forgetRoms, putRom, type RomSummary } from "./localSaves";
import { backUpLibrary, backUpRom, forgetBackUp, forgetPlayed, loadPlayed, markPlayed, mergeLibrary, missingFromAccount, resetBackUpState } from "./romLibrary";

vi.mock("./cloudApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./cloudApi")>()),
  uploadCloudRom: vi.fn(),
}));
const upload = vi.mocked(uploadCloudRom);

const local = (romHash: string, lastPlayedAt: number): RomSummary => ({
  romHash,
  fileName: `${romHash}.gb`,
  title: romHash.toUpperCase(),
  size: 32768,
  addedAt: lastPlayedAt,
  lastPlayedAt,
});

const cloud = (romHash: string, uploadedAt: number): CloudRomMeta => ({
  romHash,
  fileName: `${romHash}.gb`,
  title: "",
  size: 32768,
  uploadedAt,
});

describe("mergeLibrary", () => {
  it("lists local games only when signed out", () => {
    expect(mergeLibrary([local("a", 1)], null)).toEqual([expect.objectContaining({ romHash: "a", onDevice: true, inCloud: false })]);
  });

  it("marks games in both places and adds account-only games", () => {
    const merged = mergeLibrary([local("a", 10)], [cloud("a", 5), cloud("b", 20)]);
    expect(merged.map((e) => [e.romHash, e.onDevice, e.inCloud])).toEqual([
      ["b", false, true],
      ["a", true, true],
    ]);
    // No header title stored: fall back to the file name.
    expect(merged[0]!.title).toBe("b.gb");
  });

  it("shows the names the player gave games, on this device or only in the account", () => {
    const merged = mergeLibrary([local("a", 10)], [cloud("b", 20)], { a: "Game A", b: "Game B" });
    expect(merged.map((e) => e.title)).toEqual(["Game B", "Game A"]);
  });

  it("knows an account-only game was played here, and orders it by that", () => {
    const merged = mergeLibrary([local("a", 10)], [cloud("b", 5), cloud("c", 7)], {}, { b: 20 });
    expect(merged.map((e) => [e.romHash, e.playedHere, e.lastPlayedAt])).toEqual([
      ["b", true, 20],
      ["a", true, 10],
      ["c", false, 7],
    ]);
  });
});

describe("when games were played here", () => {
  let stored: string | null;
  beforeEach(() => {
    stored = null;
    vi.stubGlobal("localStorage", { getItem: () => stored, setItem: (_key: string, value: string) => (stored = value) });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is kept until the game is forgotten", () => {
    markPlayed("a", 1);
    markPlayed("b", 2);
    markPlayed("a", 3);
    expect(loadPlayed()).toEqual({ a: 3, b: 2 });
    forgetPlayed("a");
    expect(loadPlayed()).toEqual({ b: 2 });
  });

  it("ignores damaged data", () => {
    stored = "{nope";
    expect(loadPlayed()).toEqual({});
    stored = '{"a":"x","b":2}';
    expect(loadPlayed()).toEqual({ b: 2 });
  });
});

const ME = "me@example.com";

const stored = (romHash: string, owner?: string) =>
  putRom({
    romHash,
    fileName: `${romHash}.gb`,
    title: "T",
    data: new Uint8Array(4).buffer,
    addedAt: 1,
    lastPlayedAt: 1,
    ...(owner ? { owner } : {}),
  });

const account = (roms: string[], removed: string[] = []): ListRomsResponse => ({
  roms: roms.map((h) => cloud(h, 1)),
  removed,
});

describe("backing up to the account", () => {
  beforeEach(() => {
    resetBackUpState();
    upload.mockReset().mockResolvedValue(undefined);
  });
  afterEach(() => forgetRoms());

  it("uploads only games the account doesn't have and the player didn't remove", async () => {
    await Promise.all(["a", "b", "c"].map((h) => stored(h)));
    const n = await backUpLibrary(account(["a"], ["b"]), ME, new AbortController().signal);
    expect(n).toBe(1);
    expect(upload.mock.calls.map(([rom]) => rom.romHash)).toEqual(["c"]);
  });

  it("leaves another account's games in this browser alone", async () => {
    await stored("a", ME);
    await stored("b", "other@example.com");
    expect(await backUpLibrary(account([]), ME, new AbortController().signal)).toBe(1);
    expect(upload.mock.calls.map(([rom]) => rom.romHash)).toEqual(["a"]);
  });

  it("stops at library_full", async () => {
    await Promise.all(["a", "b"].map((h) => stored(h)));
    upload.mockRejectedValue(new CloudRomError("library_full"));
    expect(await backUpLibrary(account([]), ME, new AbortController().signal)).toBe(0);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("stops when aborted", async () => {
    await Promise.all(["a", "b"].map((h) => stored(h)));
    const stop = new AbortController();
    upload.mockImplementation(async () => stop.abort());
    expect(await backUpLibrary(account([]), ME, stop.signal)).toBe(1);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("shares one request between concurrent uploads of the same game", async () => {
    const rom = { romHash: "a", fileName: "a.gb", title: "A", data: new ArrayBuffer(4) };
    await Promise.all([backUpRom(rom), backUpRom(rom)]);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("doesn't upload again from an out-of-date list after an upload finished", async () => {
    await stored("a");
    await backUpRom({ romHash: "a", fileName: "a.gb", title: "A", data: new ArrayBuffer(4) });
    const staleList = account([]);
    expect(missingFromAccount([local("a", 1)], staleList)).toEqual([]);
    expect(await backUpLibrary(staleList, ME, new AbortController().signal)).toBe(0);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  const rom = { romHash: "a", fileName: "a.gb", title: "A", data: new ArrayBuffer(4) };

  it("uploads a picked game again after it was removed from the account", async () => {
    await backUpRom(rom);
    forgetBackUp("a");
    await backUpRom(rom, true);
    expect(upload.mock.calls.map(([, picked]) => picked)).toEqual([false, true]);
  });

  it("uploads a picked game even if this page uploaded it before (removed on another device)", async () => {
    await backUpRom(rom);
    await backUpRom(rom, true);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("forgets the previous account's uploads on account change", async () => {
    await backUpRom(rom);
    resetBackUpState();
    await backUpRom(rom);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("doesn't record an upload that finished after the account changed", async () => {
    let finish!: () => void;
    upload.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const first = backUpRom(rom);
    resetBackUpState();
    finish();
    await first;
    await backUpRom(rom);
    expect(upload).toHaveBeenCalledTimes(2);
  });

  it("a pick reuses a background upload of the same game that worked", async () => {
    let finish!: () => void;
    upload.mockImplementationOnce(() => new Promise<void>((resolve) => (finish = resolve)));
    const background = backUpRom(rom);
    const picked = backUpRom(rom, true);
    finish();
    await Promise.all([background, picked]);
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("a pick uploads after a background upload of the same game was refused", async () => {
    let refuse!: () => void;
    upload.mockImplementationOnce(() => new Promise<void>((_, reject) => (refuse = () => reject(new CloudRomError("removed")))));
    const background = backUpRom(rom).catch(() => {});
    const picked = backUpRom(rom, true);
    refuse();
    await Promise.all([background, picked]);
    expect(upload.mock.calls.map(([, p]) => p)).toEqual([false, true]);
  });
});
