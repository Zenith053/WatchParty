# WatchParty

Watch YouTube videos in sync with friends. One person hosts, everyone else follows along, and the room shares a chat and a video queue.

- The host and co-hosts play, pause, seek and change the video for everyone
- Anyone can add to the queue, upvote videos, and vote to skip
- Live chat and emoji reactions
- If the host leaves, the person who joined earliest takes over

Built with Node.js, Express, WebSocket (`ws`), Redis and PostgreSQL. To try it, jump to [Run it locally](#run-it-locally).

## Architecture

Servers hold the open connections and a working copy of the playback state. Redis holds the live state and links the servers together. Postgres holds what must last.

```mermaid
flowchart LR
  sam["<b>Sam's browser</b><br/>Host"]
  priya["<b>Priya's browser</b><br/>Guest"]
  A["<b>Server A</b><br/>Node.js"]
  B["<b>Server B</b><br/>Node.js"]
  subgraph redis["Redis"]
    store[("<b>Stored state</b><br/>Video position, members,<br/>last 200 chat messages")]
    pub{{"<b>Pub/Sub</b><br/>One channel per room"}}
  end
  pg[("<b>Postgres</b><br/>Rooms, members,<br/>queue, votes")]

  sam <-->|WebSocket| A
  priya <-->|WebSocket| B
  A & B <-->|save and read| store
  A & B <-->|publish and receive| pub
  A & B <-->|SQL| pg
```

The video itself streams from YouTube straight to each browser and never passes through the servers.

### What happens when the host presses Play

Sam is the host on server A. Priya is a guest in the same room, on server B.

```mermaid
sequenceDiagram
  participant S as Sam's browser
  participant A as Server A
  participant R as Redis
  participant B as Server B
  participant P as Priya's browser

  S->>A: PLAY at 42 seconds
  Note over A: Check that Sam is<br/>host or co-host
  A->>R: Save position and "playing"
  A->>R: Publish PLAY on the room's channel
  par To everyone on server A
    R-->>A: PLAY
    A-->>S: PLAY
  and To everyone on server B
    R-->>B: PLAY
    B-->>P: PLAY
  end
```

The state is saved before it is announced, so anyone who joins later can be given the current position.

## Inside one server

This is the component view, level 3 in the [C4 model](https://c4model.com). Web requests take the left side, and live messages take the right.

```mermaid
flowchart TB
  browser["<b>Browser</b>"]
  subgraph server["One Node.js server"]
    index["<b>index.js</b><br/>Entry point, checks invite token"]
    gateway["<b>APIGateway</b><br/>HTTP routes, request limit"]
    sync["<b>syncService</b><br/>Join, leave, route messages"]
    roomsvc["<b>roomService</b><br/>Create and join rooms"]
    commands["<b>16 commands</b><br/>One class per user action"]
    subgraph shared["Shared services"]
      queue["<b>queueService</b><br/>Queue, upvotes, skips"]
      state["<b>StateStore</b><br/>Position, play or pause"]
      chat["<b>ChatService</b><br/>Last 200 messages"]
      rooms["<b>RoomManager</b><br/>Members, sockets, Pub/Sub"]
    end
    db["<b>db.js</b><br/>One query() function"]
    rc["<b>RedisClient</b><br/>Redis connections"]
  end
  pg[("<b>Postgres</b>")]
  redis[("<b>Redis</b>")]

  browser -->|HTTP and WebSocket| index
  index -->|/api requests| gateway
  index -->|WebSocket messages| sync
  gateway --> roomsvc
  sync -->|validate, then run| commands
  commands --> shared
  roomsvc --> db
  queue --> db
  state --> rc
  chat --> rc
  rooms --> rc
  db --> pg
  rc --> redis
```

To keep the drawing readable, a few links are left out. For example, `syncService` also calls the shared services directly when someone joins or leaves.

| Component | What it does |
|---|---|
| [`index.js`](server/index.js) | Connects to Redis and Postgres, serves the site, and checks the invite token before opening a WebSocket. |
| [`APIGateway`](server/gateway.js) | Handles web requests: create a room, join a room, health check. Allows 100 requests a minute per IP address. |
| [`roomService`](server/roomService.js) | Creates rooms with a random invite token, checks tokens, and makes the first person to join the host. |
| [`syncService`](server/syncService.js) | Handles joining and leaving, sends newcomers the current video and queue, and passes every other message to a command. |
| [Commands](server/commands) | `CommandRegistry` finds the class for a message type. The class validates the request, then runs it. |
| [`StateStore`](server/stateStore.js) | Saves the video, position and status in Redis. Works out the current position from the time it was saved. |
| [`RoomManager`](server/RoomManager.js) | Keeps the member list in Redis and the open sockets in memory. Publishes to a room's channel and forwards what arrives. |
| [`ChatService`](server/ChatService.js) | Stores the last 200 messages of each room in a Redis list. |
| [`queueService`](server/queueService.js) | Stores the video queue and the votes, with one upvote per person per video. |
| [`eventBus`](server/eventBus.js) | Announces events inside one server. Used for logging. |
| [`db.js`](server/db.js) | Gives every file the same `query()` function. Uses memory if Postgres can't be reached at startup. |
| [`RedisClient`](server/RedisClient.js) | Opens one connection for commands and a separate one for listening to Pub/Sub. |

## Main classes

The 16 commands are grouped here by purpose. In the code, each one is its own class that extends `BaseCommand`.

```mermaid
classDiagram
  class BaseCommand {
    <<abstract>>
    +ctx
    +isAuthorised()
    +validate(msg)
    +execute(msg)
    +send(msg)
    +broadcast(msg)
  }
  class PlaybackCommands {
    Play
    Pause
    Seek
    Load
  }
  class QueueCommands {
    QueueAdd
    QueueUpvote
    QueueRemove
    SkipVote
    VideoEnded
  }
  class ChatAndPeopleCommands {
    ChatMsg
    ChatReaction
    SetName
    GrantCohost
  }
  class SyncCommands {
    SyncCheck
    SyncRequest
    SyncResponse
  }
  BaseCommand <|-- PlaybackCommands
  BaseCommand <|-- QueueCommands
  BaseCommand <|-- ChatAndPeopleCommands
  BaseCommand <|-- SyncCommands
```

Every command is handed the services it needs through `ctx`:

```mermaid
classDiagram
  class BaseCommand {
    <<abstract>>
    +ctx
  }
  class RoomManager {
    +localWs
    +addMember()
    +removeMember()
    +getMembers()
    +setRole()
    +broadcast()
    +sendToMember()
  }
  class RoomMember {
    +ws
    +userId
    +role
    +displayName
    +joinedAt
  }
  class ChatService {
    +MAX_HISTORY = 200
    +append()
    +getHistory()
    +clear()
  }
  class RoomEventBus {
    +emitRoom()
    +onRoom()
    +teardownRoom()
  }
  BaseCommand --> RoomManager : ctx
  BaseCommand --> ChatService : ctx
  BaseCommand --> RoomEventBus : ctx
  RoomManager --> RoomMember : uses
```

State and storage:

```mermaid
classDiagram
  class StateStore {
    <<singleton>>
    +getInstance()
    +setState()
    +getState()
    +deleteState()
  }
  class RoomStateMachine {
    +state
    +canTransition(to)
    +transition(to)
  }
  class DatabaseStrategy {
    <<interface>>
    +query(text, params)
    +initDb()
  }
  class PostgresStrategy
  class MemoryStrategy
  StateStore --> RoomStateMachine : checks changes
  DatabaseStrategy <|-- PostgresStrategy
  DatabaseStrategy <|-- MemoryStrategy
```

### Design patterns

| Pattern | Where | Why |
|---|---|---|
| Command | `BaseCommand` and its 16 classes | A new action is a new class and one line in the registry. The code that routes messages stays the same. |
| Strategy | `DatabaseStrategy` | The rest of the app calls `query()` and doesn't know which database is behind it. |
| Singleton | `StateStore`, `eventBus` | One shared object per server. |
| State machine | `RoomStateMachine` | Lists which changes make sense, such as playing to paused. |
| Observer | `RoomEventBus` | Code announces an event, and anyone interested listens. |
| Dependency injection | `ctx` | Commands are handed their tools, so tests can hand in fake ones. |

## Limits

- Up to 20 active rooms, with 10 people in each. `WP_MAX_MEMBERS_PER_ROOM` changes the second number.
- Invite links expire after 24 hours without use.
- Redis is required. The server won't start without it.
- Each server keeps its own copy of the playback state. If a room is split across servers, someone who joins late can be given an old position.

## Run it locally

You need [Node.js](https://nodejs.org) 20 or newer and [Docker](https://www.docker.com), which is used here to run Redis.

**1. Get the code**

```bash
git clone https://github.com/Zenith053/WatchParty.git
cd WatchParty
npm ci
```

**2. Start Redis**

```bash
docker run -d --name watchparty-redis -p 6379:6379 redis:7-alpine
```

Skip this if you already have Redis on port 6379.

**3. Start the app**

```bash
npm start
```

Wait for `Server ready`, then open <http://localhost:3000>.

**4. Try it**

Create a room, then open its invite link in a second browser window. Load a YouTube link in the first window and press Play. Both should play together.

### Keep data after a restart

Without Postgres, the app keeps rooms and queues in memory and loses them when it stops. To keep them, start Postgres:

```bash
docker run -d --name watchparty-db -p 5433:5432 \
  -e POSTGRES_PASSWORD=watchparty -e POSTGRES_DB=watchparty postgres:16-alpine
```

Then add this line to `.env` and restart the app. It creates the tables itself.

```bash
WP_DATABASE_URL=postgresql://postgres:watchparty@localhost:5433/watchparty
```

### Run two servers

Set up Postgres as above, so that both servers know about the same rooms. Keep the first server running, and start another in a second terminal (macOS or Linux):

```bash
WP_PORT=3001 npm start
```

Open an invite link, then open it in another window with `3000` changed to `3001`. The two windows are now on different servers, linked by Redis.

### Settings

Set these in `.env`, or as environment variables, which take priority.

| Variable | Default | Purpose |
|---|---|---|
| `WP_PORT` | `3000` | Port to listen on |
| `WP_REDIS_URL` | `redis://localhost:6379` | Redis address |
| `WP_DATABASE_URL` | `postgresql://127.0.0.1:5432/watchparty` | Postgres address |
| `WP_BASE_URL` | taken from the request | Address used in invite links |
| `WP_MAX_MEMBERS_PER_ROOM` | `10` | People allowed in one room |

### If something goes wrong

| What you see | What to do |
|---|---|
| A Redis connection error at startup | Check that Redis is running: `docker start watchparty-redis` |
| `EADDRINUSE` | Port 3000 is taken. Set `WP_PORT` to another number. |
| `PostgreSQL unavailable, switching to in-memory mode` | Fine for a quick try. Otherwise check `WP_DATABASE_URL`. |

`http://localhost:3000/api/health/deep` shows whether the app can reach Redis and its database.

For the scalability tests, see [loadtest/README.md](loadtest/README.md).
