import test from "node:test";
import assert from "node:assert/strict";
import { useStudyStore, validateData } from "../src/stores/study.js";

const document = { id: "doc1", version: "v1", title: "Python news", url: "https://blog.python.org/example", source_id: "python", topics: ["python"], reading_minutes: 5 };

test("daily refresh keeps displayed items, ignores consume slots, and task conversion is idempotent", async () => {
  const store = useStudyStore();
  const project = store.state.projects[0];
  await store.updateBriefPreferences({ topics: ["python"], projectTopics: { [project.id]: ["python"] } });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ documents: [document, ...[2, 3, 4].map((i) => ({ ...document, id: `doc${i}` }))] }) });
  try {
    await store.refreshBriefs();
    assert.equal(store.briefToday.length, 3);
    const id = store.briefToday[0].id;
    assert.deepEqual(store.briefReasons[id], { topics: ["python"], projects: [{ id: project.id, name: project.name }] });
    await store.updateBriefPreferences({ topics: ["vue"], projectTopics: {} });
    assert.deepEqual(store.briefReasons[id], { topics: ["python"], projects: [{ id: project.id, name: project.name }] });
    await store.setBriefFeedback(id, { ignored: true, favorite: true });
    await store.refreshBriefs();
    assert.equal(store.briefToday.length, 3);
    assert.ok(store.briefToday.some((entry) => entry.id === id));
    const before = store.state.tasks.length;
    store.openBriefTaskDraft(id);
    store.ui.taskModal = false;
    assert.equal(store.state.tasks.length, before);
    const draft = { ...store.ui.taskDefaults, dueDate: "", priority: "medium", status: "todo" };
    await store.saveTask(draft);
    await store.saveTask(draft);
    assert.equal(store.state.tasks.length, before + 1);
    assert.equal(store.state.tasks[0].source.document_id, id);
    assert.equal(store.state.tasks[0].id, `brief-${id}`);
    const existingId = store.state.tasks[0].id;
    await store.saveTask({ ...draft, id: existingId, title: "编辑后的任务" });
    assert.equal(store.state.tasks[0].id, existingId);
    assert.equal(store.state.tasks[0].title, "编辑后的任务");
    assert.equal(validateData(JSON.parse(store.exportData())).settings.brief.feedback[id].favorite, true);
  } finally { globalThis.fetch = oldFetch; }
});

 test("backup validation accepts old v1 and retains source and brief data", () => {
  const store = useStudyStore();
  const oldBackup = JSON.parse(store.exportData());
  delete oldBackup.settings.brief;
  for (const task of oldBackup.tasks) delete task.source;
  assert.equal(validateData(oldBackup).settings.brief, undefined);
  const current = JSON.parse(store.exportData());
  const parsed = validateData(current);
  assert.equal(parsed.tasks.find((task) => task.source)?.source.document_id, "doc1");
  assert.equal(parsed.settings.brief.feedback.doc1.favorite, true);
});

test("import merges brief state without replacing current choices and remaps projects", async () => {
  const { mergeBriefData } = await import("../src/stores/study.js");
  const a = { preferences: { topics: ["vue"], sources: [], excludeWords: [], projectTopics: { local: ["vue"] } }, days: { "2026-01-01": ["a", "b"] }, feedback: { a: { favorite: false } }, documents: [{ id: "a", title: "current" }] };
  const b = { preferences: { topics: ["python", "vue"], sources: ["python"], excludeWords: [], projectTopics: { old: ["python"] } }, days: { "2026-01-01": ["a", "c", "d"] }, reasons: { "2026-01-01": { c: { topics: ["python"], projects: [{ id: "old", name: "旧项目" }, { id: "skipped", name: "未导入" }] } } }, feedback: { a: { favorite: true }, c: { read: true } }, documents: [{ id: "a", title: "stale" }, { id: "c" }] };
  const result = mergeBriefData(a, b, { old: "local" });
  assert.deepEqual(result.preferences.topics, ["vue", "python"]);
  assert.deepEqual(result.preferences.projectTopics.local, ["vue", "python"]);
  assert.deepEqual(result.days["2026-01-01"], ["a", "b", "c"]);
  assert.deepEqual(result.feedback, { a: { favorite: false }, c: { read: true } });
  assert.deepEqual(result.reasons["2026-01-01"].c.projects, [{ id: "local", name: "旧项目" }]);
  assert.equal(result.documents.find((d) => d.id === "a").title, "current");
  assert.equal(mergeBriefData(a, undefined), a);
});



test("source task IDs are stable and only matching create collisions become conflicts", async () => {
  const { briefTaskId, isBriefCreateConflict } = await import("../src/stores/study.js");
  const id = briefTaskId("a".repeat(64));
  assert.equal(id, briefTaskId("a".repeat(64)));
  assert.notEqual(id, briefTaskId("b".repeat(64)));
  const op = { id, kind: "tasks", action: "create", after: { source: { document_id: "a".repeat(64) } } };
  assert.equal(isBriefCreateConflict(op, { code: "ID_EXISTS" }), true);
  assert.equal(isBriefCreateConflict({ ...op, id: "other" }, { code: "ID_EXISTS" }), false);
  assert.equal(isBriefCreateConflict(op, { code: "OTHER" }), false);
  assert.equal(isBriefCreateConflict({ ...op, action: "update" }, { code: "ID_EXISTS" }), false);
  assert.equal(briefTaskId("a".repeat(180)).length, 186);
  assert.throws(() => briefTaskId("a".repeat(181)));
  assert.throws(() => briefTaskId("../invalid"));
});


test("refresh ignores stale requests and avoids unchanged writes", async () => {
  const store = useStudyStore();
  const oldFetch = globalThis.fetch;
  let finishFirst;
  const first = new Promise((resolve) => { finishFirst = resolve; });
  let calls = 0;
  globalThis.fetch = () => ++calls === 1 ? first : Promise.resolve({ ok: true, json: async () => ({ documents: [document] }) });
  try {
    const stale = store.refreshBriefs();
    await store.refreshBriefs();
    const before = store.state.settings.brief;
    finishFirst({ ok: true, json: async () => ({ documents: [{ ...document, title: "旧响应" }] }) });
    await stale;
    assert.equal(store.briefDocuments.find((doc) => doc.id === document.id).title, document.title);
    await store.refreshBriefs();
    assert.equal(store.state.settings.brief, before);
  } finally { globalThis.fetch = oldFetch; }
});


test("rejects unsafe imported document and citation links", () => {
  const backup = JSON.parse(useStudyStore().exportData());
  backup.settings.brief.documents = [{ ...document, url: "javascript:alert(1)" }];
  assert.throws(() => validateData(backup), /链接/);
  backup.settings.brief.documents = [{ ...document, summary: { claims: [{ citations: [{ url: "javascript:alert(1)" }] }] } }];
  assert.throws(() => validateData(backup), /链接/);
});
