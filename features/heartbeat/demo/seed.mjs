import path from 'node:path';
import { atomicJson, DAY_BOUNDARY_VERSION } from '../../../core/common.mjs';
import { userMessageSummaryHash } from '../../../core/user-message-counts.mjs';
import { heartbeatRelative, validateHeartbeatDocument } from '../backend/schema.mjs';

// Anonymous simulated observations, not original messages or model evidence.
export async function initializeDemo({ config, packets, activity }) {
  for (const packet of packets) for (const day of packet.days) {
    const document = { schema_version: 1, source_id: packet.source.source_id, date: day.date,
      input_hash: day.input_hash, day_boundary_version: DAY_BOUNDARY_VERSION,
      change: { updated_at: new Date(day.generated_at).toISOString(), updated_by: packet.source.source_id, change_id: 'demo-heartbeat-' + day.date }, projects: {} };
    for (const row of day.projects) {
      const { observations } = activity(row.project_id, day.date, packet.source.source_id);
      document.projects[row.project_id] = { summary_hash: userMessageSummaryHash(row), coverage: day.coverage.status, observations };
    }
    validateHeartbeatDocument(document);
    await atomicJson(path.join(config.dataRoot, heartbeatRelative(packet.source.source_id, day.date)), document);
  }
}
