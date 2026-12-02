import demoContent from "./demo-content.json" with { type: "json" };
import { addDays, dateKey } from "../utils/date.js";

// 用参考日生成相对日期，首次打开和恢复演示时都能看到近期任务，而非固定的过期样例。
export function createDemoData(referenceDate = dateKey()) {
  const createdAt = `${addDays(referenceDate, -20)}T08:00:00.000+08:00`;
  const projects = demoContent.projects.map(({ dueOffset, ...project }) => ({
    ...project,
    dueDate: addDays(referenceDate, dueOffset),
    createdAt,
  }));
  const tasks = demoContent.tasks.map(
    (
      [
        title,
        projectId,
        offset,
        priority,
        status,
        estimatedMinutes,
        description,
      ],
      index,
    ) => ({
      id: `task-${index + 1}`,
      title,
      description,
      projectId,
      priority,
      status,
      estimatedMinutes,
      dueDate: addDays(referenceDate, offset),
      createdAt,
      completedAt:
        status === "done"
          ? `${addDays(referenceDate, offset)}T10:00:00.000+08:00`
          : null,
    }),
  );
  const sessions = [];
  for (let offset = -27; offset <= 0; offset += 1) {
    if (offset % 5 === 0 && offset !== 0) continue;
    const minutes =
      offset === 0 ? 75 : [45, 90, 120, 65, 100, 35, 80][Math.abs(offset) % 7];
    sessions.push({
      id: `session-demo-${offset + 28}`,
      date: addDays(referenceDate, offset),
      minutes,
      taskId: "",
    });
  }
  return {
    version: 1,
    projects,
    tasks,
    sessions,
    settings: {
      name: "同学",
      dailyGoal: 120,
      focusMinutes: 25,
      theme: "light",
    },
  };
}
