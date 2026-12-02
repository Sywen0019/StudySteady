import test from "node:test";
import assert from "node:assert/strict";
import { useStudyStore } from "../src/stores/study.js";

test("local midnight starts a fresh allowance without repeating history; unmatched preferences stay empty", async () => {
  const NativeDate = globalThis.Date;
  const originalFetch = globalThis.fetch;
  let clock = new NativeDate(2041, 4, 11, 23, 59, 0).getTime();
  class ControlledDate extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [clock])); }
    static now() { return clock; }
  }
  globalThis.Date = ControlledDate;
  const store = useStudyStore();
  const documents = Array.from({ length: 7 }, (_, i) => ({ id: `midnight${i}`, version: "v1", title: `Python ${i}`, url: `https://blog.python.org/${i}`, source_id: "python", topics: ["python"], reading_minutes: 5 }));
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ sources: [], documents }) });
  try {
    await store.updateBriefPreferences({ topics: ["python"], sources: [], excludeWords: [], projectTopics: {} });
    await store.refreshBriefs();
    const firstDay = store.briefToday.map((doc) => doc.id);
    assert.equal(firstDay.length, 3);
    await store.setBriefFeedback(firstDay[0], { ignored: true });
    await store.refreshBriefs();
    assert.deepEqual(store.briefToday.map((doc) => doc.id), firstDay);
    clock = new NativeDate(2041, 4, 12, 0, 1, 0).getTime();
    await store.refreshBriefs();
    const secondDay = store.briefToday.map((doc) => doc.id);
    assert.equal(secondDay.length, 3);
    assert.ok(secondDay.every((id) => !firstDay.includes(id)));
    assert.deepEqual(store.state.settings.brief.days["2041-05-11"], firstDay);
    assert.deepEqual(store.state.settings.brief.days["2041-05-12"], secondDay);
    await store.refreshBriefs();
    assert.deepEqual(store.briefToday.map((doc) => doc.id), secondDay);
    clock = new NativeDate(2041, 4, 13, 0, 1, 0).getTime();
    await store.updateBriefPreferences({ topics: ["未匹配主题"], projectTopics: {} });
    await store.refreshBriefs();
    assert.deepEqual(store.briefToday, []);
    assert.equal(store.briefStatus, "ready");
    assert.equal(store.briefError, "");
    assert.deepEqual(store.state.settings.brief.days["2041-05-11"], firstDay);
    assert.deepEqual(store.state.settings.brief.days["2041-05-12"], secondDay);
  } finally {
    globalThis.Date = NativeDate;
    globalThis.fetch = originalFetch;
  }
});
