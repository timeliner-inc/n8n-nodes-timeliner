# n8n-nodes-timeliner

[Timeliner](https://timeliner.io) for [n8n](https://n8n.io): create tasks, upload versions for review, add comments and move statuses, and start workflows when something happens in a Timeliner workspace.

The package holds two nodes and one credential:

- **Timeliner** (action node): create a task, move a task to a status, upload a version, add a comment.
- **Timeliner Trigger**: starts a workflow when a task changes status, a version is uploaded, a comment is added or a post is published.
- **Timeliner API** (credential): a workspace API key.

Both nodes call the public Timeliner API (`/api/v1/*`), documented at [timeliner.io/docs/api](https://timeliner.io/docs/api).

## Install

**Self-hosted n8n** (1.93.0 or later). An n8n owner or admin opens **Instance settings → Community nodes** (**Settings → Community nodes** on older versions), selects **Install** (**Install a community node** when none is installed yet), enters `n8n-nodes-timeliner`, ticks the risk box, and selects **Install**. After that, search for "Timeliner" in the nodes panel.

n8n 3.0 and later install only community nodes n8n has verified, unless the instance is started with `N8N_UNVERIFIED_PACKAGES_ENABLED=true`. Until this package is verified, set that variable on n8n 3.x; n8n 1.x and 2.x allow it by default.

**n8n Cloud.** Cloud only offers community nodes that n8n has verified. Once this package is verified, an n8n owner or admin searches for "Timeliner" in the nodes panel, opens it and selects **Install node**; after that everyone in the instance can use it.

## Credentials: Timeliner API

| Field | What to enter |
|---|---|
| **API Key** | A workspace API key (it starts with `tlsk_`). A Timeliner workspace admin creates one under **Settings → Integrations → API & webhooks**. |
| **Base URL** | Leave it as `https://timeliner.io` unless Timeliner gave you another address. |

n8n checks the key when you save the credential. A key only works in the one workspace it was made in.

The key needs access to every resource the workflow uses. **Full access** covers all of them. With a **Custom** key, grant these:

| Used for | Access the key needs |
|---|---|
| Task → Create (Brand and Project lists) | Tasks: Write, Projects & brands: Read |
| Task → Move Status (Status list) | Tasks: Write |
| Version → Upload File / Upload From URL | Files: Write |
| Comment → Add | Tasks: Write |
| Timeliner Trigger | Webhooks: Write |

## Timeliner node: operations

| Resource | Operation | What it does |
|---|---|---|
| Task | **Create** | Creates a task in a project. Pick the **Brand** first; the **Project** list then shows that brand's projects. Set the **Title** (up to 200 characters) and the built-in **Status** the task starts in (To Do by default). Every built-in status but Admin Approval can be picked here; to put a task in Admin Approval, create it and then use **Move Status**. |
| Task | **Move Status** | Moves a task to a status. The **Status** list holds the built-in statuses and the workspace's custom statuses. **Admin Approval** works only on a brand that has that stage; on any other brand Timeliner refuses the move and the task stays where it was. |
| Version | **Upload File** | Uploads the item's binary file (the **Input Binary Field**, `data` by default) as the task's new version, ready for review. Big files go up in parts. **File Name** is optional and keeps the file's own name when empty. |
| Version | **Upload From URL** | Timeliner downloads a public `http(s)` link (up to 100 MB, reachable without signing in) and attaches it as the task's new version. |
| Comment | **Add** | Adds a comment to a task (up to 10,000 characters). **Visibility**: the key's default, **Public** (clients see it) or **Team Only**. The output is the new comment, its id at `{{ $json.id }}`. |

Every operation except Task → Create takes a **Task ID** (36 characters). It usually comes from a Timeliner Trigger, for example `{{ $json.data.taskId }}`, or from an earlier Task → Create step.

## Timeliner Trigger: events

Pick one or more events:

| Event | Fires when |
|---|---|
| `task.status_changed` | A task moves to another status. `data` includes `taskId`, `title`, `statusGroup`, `previousStatusGroup` and `actorName`. |
| `version.uploaded` | A new version of a task is uploaded for review. `data` includes `taskId`, `fileId`, `fileName`, `versionNumber` and `uploadedBy`. |
| `comment.created` | A teammate, a client or an AI adds a review comment. `data` includes `commentId`, `taskId`, `text` (up to 2,000 characters), `authorName`, `authorKind` and `visibility`. |
| `post.published` | A scheduled post goes live on at least one platform. `data` includes `postId`, `taskId`, `platforms` and `publishedAt`. |

Each event starts the workflow with one item, the delivery's envelope: `id`, `type`, `apiVersion`, `createdAt`, `workspaceId` and `data`. The full payload of every event is in the API docs under **Webhooks**. A delivery sent with **Send test event** in Timeliner carries `"test": true`, and its `data` is a sample.

### How the trigger works

- **When you activate the workflow** (or click **Listen for test event**), the trigger subscribes the workflow's webhook address to the picked events in Timeliner. It keeps the webhook's id and signing secret in the workflow.
- **When you deactivate the workflow**, it deletes that webhook in Timeliner.
- **Every delivery is checked before the workflow starts.** The `X-Timeliner-Signature` header must carry an HMAC-SHA256 of the exact request body, made with this webhook's secret and dated within the last 5 minutes. A delivery that fails the check gets `401`, and the workflow does not run.
- **If the webhook was turned off or changed**, activating the workflow again replaces it. Timeliner turns a webhook off after repeated failed deliveries, for example while n8n was down.

### Requirements

**A public https address.** Timeliner sends events only to a public `https://` address. Addresses on n8n Cloud already meet this. A self-hosted n8n needs its `WEBHOOK_URL` set to a public https URL, for example behind a reverse proxy or a tunnel. `http://`, `localhost` and private network addresses are refused. Activation stops with a message that names the address it tried.

**The plan's webhook limit.** Each workspace may hold a set number of webhooks, by plan:

- Studio (and the plans below it): up to 5 webhooks.
- Agency and up: up to 20 webhooks.

Every active Timeliner Trigger uses one, and so does a trigger while it listens for a test event. Webhooks made in Timeliner's settings or by other tools count too. When the workspace is at its limit, activation stops with Timeliner's message. Delete a webhook you no longer use under **Settings → Integrations → API & webhooks**, or deactivate another workflow that uses a Timeliner Trigger.

## Developing this package

```bash
pnpm install
pnpm build   # n8n-node build → dist/
pnpm lint    # n8n's community-node rules (strict mode)
```

The package has no runtime dependencies, and it has to stay that way to be verified for n8n Cloud.

Releases are published to npm by GitHub Actions (`.github/workflows/publish.yml`) when a version tag is pushed, with an npm provenance statement. A publish from anyone's machine is refused (`prepublishOnly` runs `n8n-node prerelease`).

## License

[MIT](LICENSE.md)
