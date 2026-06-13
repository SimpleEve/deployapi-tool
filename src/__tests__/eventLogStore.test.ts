import { describe, expect, it, vi } from "vitest";
import {
  EVENT_LOG_KEY,
  EVENT_LOG_PATH,
  EVENT_LOG_VERSION,
  assertNoPlaintextEventLog,
  createInMemoryEventLogStore,
  emptyEventLog,
  parsePersistedEventLog,
  persistEventLog,
  restoreEventLog,
  type EventLogStorePort,
  type PersistedEventLog,
} from "../lib/eventLogStore";
import type { EventLogEntry } from "../lib/models";

// 防御性：模块图谱含 @tauri-apps/plugin-store（静态 import 仅绑定），单测绝不触真实 store/invoke。
vi.mock("@tauri-apps/api/core", () => ({
  invoke: () => {
    throw new Error("real Tauri invoke must not be called in unit tests");
  },
}));

const fixedNow = new Date("2026-06-12T12:00:00.000Z");

const entry = (overrides: Partial<EventLogEntry> = {}): EventLogEntry => ({
  id: "evt-0-2026-06-12T11:00:00.000Z",
  at: "2026-06-12T11:00:00.000Z",
  level: "info",
  messageKey: "events.monitorPaused",
  ...overrides,
});

const slice = (overrides: Partial<PersistedEventLog> = {}): PersistedEventLog => ({
  version: EVENT_LOG_VERSION,
  savedAt: "2026-06-12T11:30:00.000Z",
  events: [entry()],
  ...overrides,
});

// ===========================================================================
// app-state change 011-event-log-system · TODO-S3 — 独立 event-log.json 持久化层。
// 契约：独立文件/版本/断言（三文件三队列三断言互不连坐）；fail-closed 零明文；
//   损坏/未来版本/缺失 → 空默认不崩；端口可注入（内存替身走同一校验路径）。
// ===========================================================================

describe("eventLogStore · 切片常量与形状 (change 011 · TODO-S3)", () => {
  it("uses an independent file/key/version — never reuses settings or runtime-cache identities", () => {
    expect(EVENT_LOG_PATH).toBe("event-log.json");
    expect(EVENT_LOG_KEY).toBe("eventLog");
    expect(EVENT_LOG_VERSION).toBe(1);
  });

  it("emptyEventLog is the safe default (no faked entries)", () => {
    expect(emptyEventLog()).toEqual({ version: EVENT_LOG_VERSION, savedAt: "", events: [] });
  });
});

describe("eventLogStore · parsePersistedEventLog 向后兼容读 (change 011 · TODO-S3)", () => {
  it("round-trips a valid slice (version normalized, entries preserved)", () => {
    const parsed = parsePersistedEventLog(
      slice({
        events: [
          entry({ params: { group: "vip", old: 1, new: 2, pct: "100%" }, tokenId: "key_x" }),
          entry({ id: "evt-1-x", messageKey: "events.logCleared" }),
        ],
      }),
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.version).toBe(EVENT_LOG_VERSION);
    expect(parsed?.events).toHaveLength(2);
    expect(parsed?.events[0].params).toEqual({ group: "vip", old: 1, new: 2, pct: "100%" });
  });

  it("rejects non-records, missing/invalid/future versions (整片弃用 → null)", () => {
    expect(parsePersistedEventLog(null)).toBeNull();
    expect(parsePersistedEventLog("garbage")).toBeNull();
    expect(parsePersistedEventLog({ events: [] })).toBeNull();
    expect(parsePersistedEventLog(slice({ version: EVENT_LOG_VERSION + 1 }))).toBeNull();
    expect(parsePersistedEventLog({ ...slice(), version: "1" })).toBeNull();
  });

  it("drops the events subtree (not the whole slice) when any entry is malformed — incl. legacy message-only entries", () => {
    // 旧版本「message 渲染串」条目缺 messageKey → 判坏 → events 回落 []（不冒充可渲染、不崩）。
    const legacy = {
      version: EVENT_LOG_VERSION,
      savedAt: "x",
      events: [{ id: "evt_1", at: "2026-06-01T00:00:00.000Z", level: "ok", message: "old rendered string" }],
    };
    expect(parsePersistedEventLog(legacy)?.events).toEqual([]);
    // 单条坏（level 非法）即弃 events 子树。
    const mixed = slice({ events: [entry(), entry({ level: "boom" as EventLogEntry["level"] })] });
    expect(parsePersistedEventLog(mixed)?.events).toEqual([]);
    // params 值非 string|number（嵌套对象）→ 判坏。
    const badParams = slice({
      events: [entry({ params: { nested: { a: 1 } } as unknown as Record<string, string> })],
    });
    expect(parsePersistedEventLog(badParams)?.events).toEqual([]);
  });

  it("tolerates a non-string savedAt (metadata) without dropping events", () => {
    const parsed = parsePersistedEventLog({ ...slice(), savedAt: 42 });
    expect(parsed?.savedAt).toBe("");
    expect(parsed?.events).toHaveLength(1);
  });
});

describe("eventLogStore · 零明文断言 fail-closed (change 011 · AC-5)", () => {
  it("passes for structured key+params content (machine-semantic values)", () => {
    expect(() =>
      assertNoPlaintextEventLog(
        slice({ events: [entry({ params: { name: "claude-prod-main", status: "valid" } })] }),
      ),
    ).not.toThrow();
  });

  it("throws on Bearer / sk- sentinels anywhere in the serialized log", () => {
    expect(() =>
      assertNoPlaintextEventLog(slice({ events: [entry({ params: { detail: "leak Bearer abc123" } })] })),
    ).toThrow(/plaintext/);
    expect(() =>
      assertNoPlaintextEventLog(slice({ events: [entry({ messageKey: "sk-FULLKEY-leaked" })] })),
    ).toThrow(/plaintext/);
  });

  it("persistEventLog refuses to save a poisoned log (fail-closed — save not reached)", async () => {
    const store = createInMemoryEventLogStore();
    await expect(
      persistEventLog(store, [entry({ params: { detail: "Bearer leaked-token" } })], fixedNow),
    ).rejects.toThrow(/plaintext/);
    expect(store.saved).toBeNull();
  });
});

describe("eventLogStore · 端口 + 编排 round-trip (change 011 · TODO-S3 / AC-4)", () => {
  it("persistEventLog stamps version + savedAt from the injected clock and saves via the port", async () => {
    const store = createInMemoryEventLogStore();
    await persistEventLog(store, [entry()], fixedNow);
    expect(store.saved?.version).toBe(EVENT_LOG_VERSION);
    expect(store.saved?.savedAt).toBe(fixedNow.toISOString());
    expect(store.saved?.events).toEqual([entry()]);
  });

  it("push→save→restore round-trip restores field-equal entries", async () => {
    const store = createInMemoryEventLogStore();
    const events = [entry({ params: { group: "vip" }, tokenId: "key_x" }), entry({ id: "evt-1-y" })];
    await persistEventLog(store, events, fixedNow);
    const restored = await restoreEventLog(store);
    expect(restored.events).toEqual(events);
  });

  it("restores to the empty default on absence / corruption / throwing load (不崩、不连坐)", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 首启缺失。
      expect(await restoreEventLog(createInMemoryEventLogStore())).toEqual(emptyEventLog());
      // 整片损坏 / 未来版本。
      expect(await restoreEventLog(createInMemoryEventLogStore("corrupted"))).toEqual(emptyEventLog());
      expect(
        await restoreEventLog(createInMemoryEventLogStore(slice({ version: EVENT_LOG_VERSION + 1 }))),
      ).toEqual(emptyEventLog());
      // load 抛错（store 不可用）。
      const throwing: EventLogStorePort = {
        load: async () => {
          throw new Error("event log store unavailable");
        },
        save: async () => {},
      };
      expect(await restoreEventLog(throwing)).toEqual(emptyEventLog());
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
});
