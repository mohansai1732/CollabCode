# CollabCode

## 1. Introduction

**CollabCode** is a real-time collaborative cloud code editor and isolated code-execution platform built for multi-user coding rooms. Authenticated users can create shared multi-file coding workspaces, invite peers via room codes or invite links, edit files simultaneously without merge conflicts using CRDTs, chat in real time, and compile/execute code on the backend inside an isolated Docker sandbox with output broadcast live to every member in the room.

---

## 2. What CollabCode Is Used For

- **Collaborative Software Development:** Pair programming, group assignments, and live debugging sessions where teammates work across multiple shared files (`main.js`, `main.py`, `main.c`, `main.cpp`, `Main.java`, etc.) with live cursor/presence awareness and automatic cloud persistence.
- **Explaining Code to Friends & Peer Mentoring:** Walking friends, classmates, or teammates through algorithms, syntax, or bugs in real time:
  - Follow each participant's active file and live cursor selection directly inside Monaco Editor.
  - Discuss changes side-by-side in the room chat panel.
  - Provide custom `stdin` and run C, C++, Java, Python, or JavaScript together—automatically broadcasting compilation errors, runtime output, exit codes, and execution timing to everyone in the room.
- **Controlled Shared Coding Sessions:** Hosts can review and approve/reject join requests before granting workspace access, mute or unmute collaborators into read-only mode, or remove participants when needed..

---

## 3. How It Works (User & System Workflow)

1. **Authentication:** Users sign in or sign up via **Clerk** (`SignInButton` / `SignUpButton` modals). Deep links such as `/join/:roomId` are preserved through `redirect_url` so signed-out invitees return straight to their invite flow after signing in.
2. **Room Creation & Access Control:**
   - **Host:** Creates a room from the Dashboard (`POST /api/rooms`). The backend generates a unique 6-character alphanumeric room code and registers the room and initial default file in **Firebase Firestore**.
   - **Collaborator:** Enters a 6-character room code or opens `/join/:roomId`, submits a join request (`POST /api/rooms/join`), and enters the workspace once the host approves the request (`POST /api/rooms/:roomId/requests/:userId`).
3. **Real-Time Workspace (`EditorWorkspace`):**
   - Loads persisted room files from Firestore (`GET /api/files?roomId=...`) and joins two Socket.IO channels:
     - **`useYjsRoom`:** Connects a `Y.Doc` to `/yjs|<roomId>` for conflict-free document synchronization and Yjs Awareness (cursors, user colors, active file, mute state).
     - **`useChatSocket`:** Connects to the root Socket.IO namespace (`room:join`) for live room chat, peer count, membership moderation events, join-request notifications, and shared execution output (`code:output`).
   - Host moderation allows toggling collaborator edit access (`isMuted` puts Monaco into `readOnly` mode) or removing members.
4. **Code Compilation & Execution:** Clicking **Run** executes the active file inside the sandbox microservice and streams the output to all collaborators' Output panels.

---

## 4. Tech Stack Used

### Frontend (`frontend/`)
- **Framework & Build:** React `^18.3.1`, Vite `^8.0.12`, React Router DOM `^7.15.0`
- **Styling & UI:** Tailwind CSS `^4.3.0`, Lucide React icons (`lucide-react`), `react-resizable-panels`
- **Code Editor:** Monaco Editor (`@monaco-editor/react`, `monaco-editor`) with local `MonacoBinding` (`y-monaco-local.js`)
- **Real-Time Sync & Networking:** Yjs (`^13.6.30`), `y-socket.io` (`^1.1.3`), `socket.io-client` (`^4.8.3`), Axios (`^1.7.9`)
- **Authentication:** `@clerk/clerk-react` (`^5.61.6`)

### Backend (`backend/`)
- **Runtime & Web Framework:** Node.js (ES Modules), Express `^4.21.2`, `cors`, `dotenv`
- **Real-Time Engine:** Socket.IO (`^4.8.1`), `y-socket.io` (`^1.1.3`), Yjs (`^13.6.23`)
- **Authentication & HTTP Client:** `@clerk/express` (`^2.1.56`), Axios (`^1.16.1`)
- **Database:** Firebase Admin SDK (`firebase-admin ^13.2.0`) -> Cloud Firestore

### Code Execution Sandbox & Infrastructure (`sandbox/`, `docker-compose.yml`, `render.yaml`)
- **Container OS & Process Control:** Docker (`ubuntu:22.04`), `dumb-init`, `iptables` / `iproute2`, `su` (`sandbox_user` UID `1001`)
- **Sandbox API Server:** Node.js 20 LTS, Express `^4.21.2`, `uuid`
- **Compilers & Runtimes:** `gcc` & `g++` (`build-essential`, C++17), OpenJDK 17 (`openjdk-17-jdk-headless`), Python 3 (`python3`), Node.js 20 (`node`)
- **Deployment Target:** Render Blueprint (`render.yaml`: static frontend site + Node backend web service + Docker sandbox web service) and Docker Compose (`docker-compose.yml`)

---

## 5. Data Flow

### A. Writing Code, Real-Time Synchronization & Persistence

```mermaid
sequenceDiagram
    participant U1 as User A
    participant S as Backend YSocketIO
    participant U2 as User B
    participant API as Backend REST
    participant DB as Firebase Firestore

    U1->>U1: Keystroke in Monaco Editor
    U1->>U1: MonacoBinding updates Y.Text in Y.Doc and Awareness
    U1->>S: Emit binary CRDT delta and cursor state over WebSocket
    S->>U2: Broadcast CRDT delta and Awareness update
    U2->>U2: Y.Doc merges update into Monaco model and remote cursor
    Note over U1,API: After 4s idle following local edit
    U1->>API: PUT /api/files/:id with roomId and content
    API->>DB: Verify room membership and persist updated file content
```

1. **Editor Capture & CRDT Update:** `MonacoBinding` (`frontend/src/y-monaco-local.js`) binds each file's Monaco `ITextModel` to a shared `Y.Text` stored inside `Y.Doc.getMap('sources')` (with language metadata in `Y.Doc.getMap('langs')`), while `provider.awareness` carries each user's cursor selection, color, mute status, and `activeFileId`.
2. **Real-Time Transport & Merge:** `SocketIOProvider` (`useYjsRoom.js`) streams incremental binary Yjs updates over WebSocket to `/yjs|<roomId>` on the Express/Socket.IO server (`YSocketIO` in `backend/server.js`), which broadcasts them to all connected peers in that room so every client merges edits deterministically with zero conflicts.
3. **Durable Autosave:** When a local transaction modifies `ytext`, `EditorWorkspace.jsx` runs a 4-second debounced save (`PUT /api/files/:id`) to persist the file contents in Firestore via `fileController.js`.

### B. Code Execution Flow

```mermaid
sequenceDiagram
    participant User as User Browser
    participant BE as Backend API
    participant DB as Firestore
    participant SB as Sandbox Container
    participant Room as Room Peers

    User->>BE: POST /api/execute with roomId, language, code, stdin, broadcast
    BE->>BE: Clerk requireAuth + rateLimit 20 req per min
    BE->>DB: Verify user is a member of roomId
    BE->>SB: POST /execute with x-sandbox-secret and 40s timeout
    SB->>SB: Validate language, code <= 100KB, stdin <= 64KB, timeout 1s-10s
    SB->>SB: Write temp workspace in /tmp/collabcode_runs/uuid
    opt Compiled language C, C++, or Java
        SB->>SB: Compile with gcc / g++ / javac with 10s limit
    end
    SB->>SB: Run via su sandbox_user UID 1001 with 64KB output cap
    SB->>SB: Remove temp run directory in finally
    SB-->>BE: stdout, stderr, compileError, exitCode, executionTimeMs
    BE-->>Room: Emit Socket.IO event code:output to app roomId
    BE-->>User: 200 OK JSON result
```

1. **Client Request:** Clicking **Run** in `EditorWorkspace.jsx` calls `POST /api/execute` (`executionApi.js`) with `{ roomId, language, code, stdin, broadcast: true }`.
2. **Backend Gate & Proxy:** `executionRoutes.js` enforces Clerk auth (`requireAuth`) and rate limiting (`20` requests/minute). `executionController.js` confirms `roomId` membership in Firestore and forwards the request to `${SANDBOX_SERVICE_URL}/execute` with optional `x-sandbox-secret` (`SANDBOX_API_SECRET`).
3. **Sandbox Validation & Execution (`sandbox/server.js`, `sandbox/runners/executeCode.js`):**
   - Validates supported languages (`c`, `cpp`/`c++`, `java`, `python`/`py`, `javascript`/`js`/`node`), input size limits (`100,000` chars code, `65,536` chars stdin, `1 MB` JSON limit), and execution timeout (`1s–10s`, default `5s`).
   - Creates an isolated temporary folder under `os.tmpdir()/collabcode_runs/<uuid>`.
   - Compiles C (`gcc`), C++ (`g++ -std=c++17`), or Java (`javac` after stripping `package ...;` declarations) with a `10s` compile timeout; returns `compileError` immediately if compilation fails.
   - Executes the binary/script under `sandbox_user` (`UID 1001`, network dropped via `iptables` in Docker containers with `NET_ADMIN` + `entrypoint.sh`) inside a minimal sanitized environment and detached process group.
   - Terminates the entire process tree if execution exceeds `timeoutMs` (`exitCode: 124`) or if `stdout`/`stderr` exceeds `64 KB` (`exitCode: 137`), then deletes the temporary directory in `finally`.
4. **Broadcast Output:** The backend returns the execution payload to the requester and emits `code:output` over Socket.IO to `app:<roomId>`, updating the Output panel for all active collaborators.

---

## 6. The Team

* **Vinay Kumar** ([@Vinay50029](https://github.com/Vinay50029))
* **Mohan Sai** ([@mohansai1732](https://github.com/mohansai1732))
* **Ashish** ([@Ashish-altf6](https://github.com/Ashish-altf6))
