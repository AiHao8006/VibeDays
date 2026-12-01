# Installation location and setup choices

This is the Agent's first-install gate, including requests made from an
unrelated code project. Read it before cloning scripts, downloading tools,
creating configuration or enrolling an endpoint. The user's current chat
project is context for their work, not the default installation destination.
Setup questions belong in the Agent's native choice interface.

## Reuse first; choose before writing

1. Read trusted existing discovery links, explicit installation paths and saved
   bindings without changing them. Reuse a matching installation and its main
   binding, identity, queues and data directory. Adding another endpoint does
   not ask for a new installation location. Preserve established
   `AIdiaryScripts/AIdiaryData` paths; do not relocate an installation as a setup
   convenience.
2. If no installation is established, inspect the actual OS, user home and
   current code-project roots. Resolve standard user folders through the OS;
   do not assume the terminal's working directory is a chosen destination. An
   unconfigured scripts copy inside another code project is source material,
   not consent to install there. A documented existing VibeDays development
   checkout can remain in its established location.
3. Show a native selection question with the actual absolute container paths
   below. State: “VibeDays and its local files will be kept here; your current
   code project will not be used.” Ask only if the user has not already chosen
   a valid location. A recommended/preselected option is not consent. Until an
   answer arrives, report `awaiting_location_choice` and perform read-only work
   only; do not create directories, clone, download tools or initialize state.
4. Validate the selected path, then install into its `VibeDaysScripts/`
   subdirectory using absolute paths. If this is an organizing installation,
   the data checkout is its adjacent `VibeDaysData/`. Upload-only needs no data
   checkout. The container itself is not a Git repository. Tell the user the
   final scripts path and preserve it for subsequent endpoint enrollment.

| System | Recommended container | Alternative |
| --- | --- | --- |
| Windows | The current user's resolved Local AppData directory plus `VibeDays`, normally `%LOCALAPPDATA%\VibeDays` | The actual Desktop directory plus `VibeDays` |
| macOS | `~/Applications/VibeDays` | The actual Desktop directory plus `VibeDays` |
| Linux / WSL | `~/VibeDays` inside the user/environment running this endpoint | An absolute `$XDG_DATA_HOME/VibeDays` when configured, otherwise `~/.local/share/VibeDays` |

The Agent expands these paths for the current user before displaying the
question. On Windows use the OS user-folder API, including a redirected
Desktop; do not build `C:\Users\NAME\Desktop` from a guessed account name.
Linux/WSL/container homes belong to that environment, independently of the
desktop host. Reuse compatible tools already installed. If a new user-local
tool is needed before cloning, place it under the selected container's
`.local/tools/`, outside the still-empty scripts clone destination.

These are suggestions, not automatic filesystem changes. Remove unsuitable
choices instead of silently selecting another path. Do not suggest system-wide
directories requiring administrator access, a code-project directory, a
temporary/download folder or an unrelated existing repository. Check the
resolved target and its nearest existing ancestors for links and project-tree
overlap; a link must not evade the project boundary. Preserve nonempty
unrecognized content and ask for a different location. Never delete it, create
a nested checkout there, or silently add a numeric suffix. A custom location
must pass the same checks. Selecting a path authorizes that concrete install;
do not repeat the location question, but honor normal host filesystem/security
prompts and explain any actual permission blocker.

The optional read-only `scripts/plan-installation.mjs` helper can assist when a
trusted complete scripts copy and compatible Node are already available. It is
not a prerequisite for choosing a destination: before the first clone, the
Agent resolves the standard folders and shows choices directly. Never clone
into the current project just to obtain the helper or bundled runtime.

## Ask with choices, not a free-text questionnaire

Use the Agent host's available native multiple-choice/question tool for every
missing setup decision: location, endpoint role, Linux once/background mode,
initial history (7 days / 30 days / all), new/existing diary, processor and optional features. In Codex, prefer an
available `request_user_input_async` or equivalent choice surface; use tools
only in modes where they are actually exposed. Other Agents use their own
native equivalent. Do not switch modes or pretend a dialog appeared merely
because a named tool is unavailable. Do not add a Web setup page to the diary.

Ask one short question at a time, or bundle a few independent questions when
the host supports it. Show two or three plain-language choices, put the
recommended option first, and include the real path or consequence in the
display. Respect the tool's schema: when it supplies a built-in custom answer,
do not duplicate it with a forbidden “Other” option. A folder picker is the
preferred custom-path interaction when available; text entry is needed only
for a custom value the host cannot select. Known choices and saved bindings
must not be asked again. Do not require novices to type JSON, canonical Agent
IDs, a directory guessed from memory, or command-line flags.

| Decision | Suggested choices |
| --- | --- |
| First install location | Recommended actual user path; alternative actual user path; host-provided custom location |
| Windows/macOS installation role | Upload only (default); organize the diary |
| Organizer local upload | Upload this selected local endpoint; do not upload it (an organizer can receive other devices' records) |
| Initial history before new registration | Last 7 days; last 30 days; all available records; require a submitted answer and preserve its fixed start on retry |
| Linux execution | Upload once now (default); show commands I will run to keep uploading |
| No diary repository yet | Configure an organizer on Windows/macOS; use an existing initialized diary; finish later |
| Existing diary destination | Verified saved repository; another authorized private repository selected through the available picker/custom answer |
| Central processor, only for organizing | Codex Luna (default); Luna with my API key; follow-up for another supported processor or explicit configure-later (`--backend none`) |
| Optional features | Returned installed feature names with enable/skip choices; unspecified features stay off |

If the host has no usable native choice tool in the current mode, state that
limitation briefly and show one compact numbered choice with the same defaults
and actual paths. A reply such as `1` is sufficient; do not demand a typed
installation path for a standard option. This is a fallback, not the standard
interaction. Wait for the explicit answer before dependent writes. An
unanswered asynchronous question, elapsed time, a preselection or successful
planning output never counts as an answer.

GitHub and model authentication retain their normal owning terminal/browser
or local credential-file flow. Explain the prompt and why it is needed; never
ask for credentials inside a choice answer or chat. Directory/role selection
does not establish repository access, successful installation or upload.

## Short first-install sequence

1. Inspect for an existing installation and establish the actual host system.
2. If needed, choose the installation container through the native dialog.
3. Resolve normal GitHub authentication/access and clone scripts into the
   selected absolute scripts path. Keep installation work out of the chat's
   unrelated code project; continue commands from the chosen scripts path.
4. Ask the missing installation role and repository choices through the same
   choice interface, preserving upload-only as the default and the organizer
   prerequisite for a new diary. For a new organizer ask its central processor
   and whether to upload the selected local endpoint; pass the submitted
   `--upload-local yes|no` and selected `--backend`, with `none` only for explicit deferral.
   Ask initial history only for a selected upload endpoint. Declining local
   upload still requires the main profile's explicit `--kind`, but no
   transcript-root inspection or history choice. The operating
   Agent can guide any explicitly selected platform after verifying its actual
   local root; do not enroll unrelated endpoints.
5. Follow [onboarding](ONBOARDING.md): desktop tray ownership, Linux finite
   upload/user-started background mode, endpoint logs and honest verification.
6. Save confirmed location, choice outcomes and next action in the private
   installation handoff. Later Agents read this established location rather
   than installing another copy beside their own projects.
