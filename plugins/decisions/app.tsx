import { definePluginApp } from "@get-bb/plugin-sdk/app";
import {
  DECISIONS_RENDERER_ID,
  DECISIONS_TIMELINE_KIND,
} from "./src/contracts.js";
import { DecisionsInteraction } from "./src/decisions-card.js";
import { DecisionTraceBody } from "./src/decision-trace.js";

export default definePluginApp((app) => {
  app.slots.pendingInteraction({
    id: DECISIONS_RENDERER_ID,
    component: DecisionsInteraction,
  });
  app.slots.experimental_timelineRenderer({
    kind: DECISIONS_TIMELINE_KIND,
    component: DecisionTraceBody,
  });
});
