/** Version drift is advisory: keep transfer results and exit status intact. */
export function scriptVersionWarning(value) {
  const live = value?.script_version;
  const retained = [value?.upload?.script_version, value?.sync?.script_version, value?.result?.script_version];
  const liveChecked = Date.parse(live?.checked_at);
  const unpersisted = retained.find(status => {
    if (status?.warning !== true || status.persistence_error !== true) return false;
    const failedChecked = Date.parse(status.checked_at);
    const contained = Array.isArray(live?.contained_revisions) ? live.contained_revisions : [];
    const requirementsProven = Array.isArray(status.required_revisions) && status.required_revisions.every(revision => revision === live?.local_revision || contained.includes(revision));
    return !(requirementsProven && live?.check_available === true && live.persistence_error !== true && Number.isFinite(liveChecked) && Number.isFinite(failedChecked) && liveChecked > failedChecked);
  });
  // A failed write can leave the live file older than the warning just found.
  if (unpersisted) return unpersisted;
  // Live installation status supersedes retained results from an earlier run.
  if (live) return live.warning === true ? live : null;
  return retained.find(status => status?.warning === true) || null;
}

export function withScriptVersion(value, status) {
  return { ...value, script_version: status, ...(status?.warning ? {
    agent_action: 'ask_user_to_update',
    agent_prompt: 'This device has a repository version warning. Would you like to update this local scripts checkout now?',
    update_action: 'update-scripts',
  } : {}) };
}

export function writeScriptVersionWarning(value, write = text => process.stderr.write(text)) {
  const status = scriptVersionWarning(value);
  if (status) write('[WARNING] VibeDays scripts differ from a newer or unresolved peer version. Uploads continue. Ask whether to update this local checkout with update-scripts; the warning remains until repository versions are synchronized.\n');
}
