// Re-export the Timeline implementation and common aliases used by callers and tests.
export {
  type EventHistory,
  type History,
  type TaskHistory,
  Timeline,
  Timeline as default,
  Timeline as TaskTimeline,
  Timeline as EventTimeline,
  Timeline as HistoryTimeline,
  Timeline as TaskEventTimeline,
  Timeline as EventsTimeline,
  Timeline as TaskEventsTimeline,
  Timeline as HistoryEventsTimeline,
  Timeline as EventList,
  type TimelineProps,
} from "../pages/TaskDetail.tsx";
