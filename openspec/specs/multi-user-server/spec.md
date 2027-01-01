# Multi-user Server Specification

## Purpose

Let one agentRide instance serve several riders, each with a library of their own, reached by the MCP tools over HTTPS from Claude Code or Codex, while a rider who runs it alone sees no change (ADR 0027).

## Requirements

### Requirement: Alone, nothing changes

Without any server setting, agentRide SHALL work as before: one library in `data/agentmotoride.db`, the terminal commands and the stdio MCP server unchanged. The multi-user parts SHALL be off until a registry exists and the HTTP server is started.

#### Scenario: A rider who never sets it up

- **WHEN** agentRide runs without `RIDE_TENANT`, a registry or the HTTP server
- **THEN** it reads and writes `data/agentmotoride.db` exactly as before

### Requirement: Tenants and their tokens

The system SHALL keep a registry of tenants in its own SQLite file (`data/registry.db`, or `RIDE_REGISTRY`): for each a random UUID (version 4) as identifier, never a counter and not derived from the email, the email address (lower case, unique), a status (active or suspended), the creation date and the time it was last seen. A tenant SHALL be given a token of 256 random bits shown once, when it is created or changed, and only a hash of it SHALL be kept. A token SHALL identify its tenant only while the tenant is active; an unknown token, a token of a suspended tenant and a token of a removed tenant SHALL identify nobody. Giving a new token SHALL end the old one at once.

#### Scenario: A lost token

- **WHEN** the administrator makes a new token for a tenant
- **THEN** the old token no longer identifies anybody and the new one does

### Requirement: One library per tenant

Each tenant SHALL have its own SQLite library at `data/tenants/<id>/agentmotoride.db`, created on first use and migrated by the versioned migrations of ADR 0022 when it is opened, so that an update changes no tenant until that tenant is next used and a backup is taken first. A tenant's data SHALL NOT be reachable with another tenant's token. An identifier that is not 8 to 40 letters, digits, hyphens or underscores SHALL be refused before it makes a path.

#### Scenario: Two riders

- **WHEN** two tenants save a roadbook each
- **THEN** each library holds only its own, and each is a separate file

### Requirement: Administration

A command `npm run admin` (and `nix run .#admin`) SHALL add a tenant by email and print its token and how to connect, list tenants (identifier, email, status, size of the library, last seen), remove a tenant (the library is kept aside, and deleted only with `--purge` and `--yes`), suspend and resume a tenant, give a new token, and back up the registry and every library to a dated folder using a consistent copy. Adding an email that is already registered, or removing a tenant that does not exist, SHALL fail with a message.

#### Scenario: Remove

- **WHEN** the administrator removes a tenant
- **THEN** its token stops working at once and its library is moved to `data/removed/` unless `--purge --yes` deletes it

### Requirement: Invite a rider's phone

The administration SHALL be able to invite a rider's phone: `admin invite <email>` SHALL make a one-time code of 192 random bits (only its hash is kept), valid for 24 hours or the hours asked for (1 to 720), and print a QR code in the terminal, the link `mobilemotoride://server?url=<server>&code=<code>`, and the expiry; `--out` SHALL save the QR code as a PNG or SVG file. An email not yet registered SHALL be registered by its invitation. `--pin` SHALL add a PIN of six digits, printed to the administrator and never part of the QR code or the link. The server SHALL exchange a code for a token of the phone's own at `POST /enrol` (a JSON body with `code`, and `pin` when there is one): the code works once and an unknown, expired or used code SHALL be answered alike (404); a PIN SHALL be checked by the server, a missing PIN SHALL cost nothing, a wrong one SHALL count, and the third SHALL burn the invitation (403 `locked`); `/enrol` SHALL be limited to 30 tries a minute in all and a body over 1 KiB SHALL be refused. A phone's token SHALL be another token than the rider's own, identify the same rider while they are active, end when the rider is suspended or removed, and be ended with `admin devices <email> --revoke` together with the invitations not yet used. The proxy SHALL expose `/enrol`.

#### Scenario: A new rider's phone

- **WHEN** the administrator invites `alice@example.org` with `--pin`, sends her the QR code, and tells her the PIN by phone
- **THEN** her app scans it, asks for the PIN, and receives a token of its own without the token ever being in the QR code; the same QR code then no longer works

#### Scenario: A QR code that leaks

- **WHEN** the QR code of an invitation is seen by someone else after the rider used it, or after 24 hours
- **THEN** it opens nothing

### Requirement: Chat assistants sign in

With `RIDE_OAUTH` on and `RIDE_SERVER_URL` set, the server SHALL also accept OAuth 2.1 sign-in for `/mcp`, beside the rider's token, which SHALL work as before. It SHALL serve `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server` (S256 PKCE, public clients, authorization code and refresh token), and `POST /oauth/register` (RFC 7591), which SHALL accept only redirect addresses of Claude, of ChatGPT (`https://chatgpt.com/connector/oauth/<id>`, an id of letters, digits, `-` and `_`, and `https://chatgpt.com/connector_platform_oauth_redirect`) or listed in `RIDE_OAUTH_REDIRECTS` (400 `invalid_redirect_uri` otherwise). `/oauth/authorize` SHALL show a page asking for a one-time code and SHALL send nothing to an address that is not the client's registered one; a request without an S256 challenge, with an unknown client or another address SHALL be refused (400) and never redirected. The code SHALL be made by `POST /oauth/link-code` with a rider's token (10 a minute), or by `admin link <rider>`; it SHALL have 8 characters, last ten minutes, work once, be kept as a hash and be tried at most 30 times a minute in all. `/oauth/token` SHALL exchange an authorization code (bound to its client, address and PKCE verifier, five minutes, once) for an access token (one hour) and a refresh token (90 days, replaced at each use, `invalid_grant` for a spent or foreign one); a code used twice SHALL end the tokens it made. A connection's access token SHALL open `/mcp` as its rider and nothing else, and SHALL stop working when the rider is suspended or removed, after `admin connections <rider> --revoke`, and when the rider's token is changed or their phones stopped. The sign-in page SHALL name the client by the address it sends the rider back to and not by what it says it is, SHALL warn the rider to continue only if they started the connection, and clients with the same addresses SHALL be one client. Without an https address (or localhost) in `RIDE_SERVER_URL` the sign-in SHALL stay off. When this is on, a 401 on `/mcp` SHALL carry `WWW-Authenticate: Bearer resource_metadata="<server>/.well-known/oauth-protected-resource"`; when it is off, no OAuth route SHALL exist and the 401 SHALL be as before. `/health` SHALL say `oauth`. Each request to a sign-in address SHALL be logged as one line of method, path and status, and never a code, a token or any other value. The proxy SHALL expose `/oauth/*` and `/.well-known/oauth-*`.

#### Scenario: A rider connects ChatGPT or Claude

- **WHEN** the rider asks the app for a code, adds the server's `/mcp` address in the chat assistant, and types the code on the page it opens
- **THEN** the assistant receives tokens and uses the rider's library, and the same code opened by anyone later does nothing

#### Scenario: A client that is not ChatGPT or Claude

- **WHEN** a client registers with an address that is not on the list, or asks for a code to be sent to another address
- **THEN** it is refused and nothing is redirected

#### Scenario: Switched off

- **WHEN** `RIDE_OAUTH` is not set
- **THEN** `/oauth/*` and the discovery pages answer 404 and the token works as before

### Requirement: Roadbooks for the phone

The server SHALL give a rider's phone its roadbooks without a file being exported or carried: `GET /roadbooks` SHALL list the rider's roadbooks (number, name, distance, riding minutes, a `stamp`, a `state`, whether a file is `ready` and, when the host runs its own Valhalla, the `mapDay` the ready file was made on), and `GET /roadbook/<number>` SHALL return that roadbook's file as `docs/roadbook-file.md` describes it. Both SHALL need a rider's token, show only that rider's library, and refuse other methods. A file is made from the saved ride and the host's own Valhalla map, kept on disk in the rider's folder with its stamp, and served at once; the `stamp` listed and carried as the file's `ETag` SHALL be that of the ready file, so a phone that sends it back in `If-None-Match` gets 304 and no body. The `state` SHALL be `current` when the ready file was made from the roadbook as it is now (route, stops, cameras, name) and on the map in use (the day of the newest `tileset_last_modified` of the host's own Valhalla servers when `VALHALLA_URL` is set, never going back to an older day, a restart included; the public server SHALL NOT be followed, and without an own server the stamp SHALL be what it was), `outdated` when it is older or there is none yet, `refreshing` while the server makes a new one, and `failed` when the last try failed (with the reason in `error`, one sentence of 80 characters or less, and a stable `errorCode` of `map_down`, `rate_limited`, `timeout` or `other`; left alone for five minutes). Listing SHALL answer at once and SHALL never wait for a file to be made. `GET /roadbook/<number>` SHALL serve the ready file even when it is outdated; only a roadbook with no file yet SHALL be made on that request, and the request SHALL wait for it at most 20 seconds and answer 202 `{"id", "state": "refreshing"}` with `Retry-After` when it is not done (the build going on, once per roadbook, however often it is asked), and 502 when it cannot be made. The list SHALL say, per roadbook, whether a file is `ready`. `POST /roadbook/<number>/refresh` SHALL start making a new file in the background when the roadbook is outdated (or failed) and answer 202 with the state, 200 when it is already current or refreshing, 404 for a roadbook that is not the rider's; at most 20 a minute. Refreshes SHALL run one at a time for the whole server, behind the first files, at most 200 waiting, and the server SHALL NOT look at the riders' libraries when the map changes: only a rider's list or tap starts one. A list SHALL start the refresh of an outdated roadbook that has a ride dated within the next 14 days, and no other. A ready file of a roadbook that no longer exists SHALL be deleted. A rider SHALL get at most 30 files a minute, and a failure of the first file SHALL answer 502 without being kept. The proxy examples SHALL pass the paths.

#### Scenario: The map is rebuilt

- **WHEN** a host with its own Valhalla rebuilds its map and a rider's phone lists the roadbooks
- **THEN** each roadbook has `state: "outdated"` and the stamp of its ready file, nothing is made, and `GET /roadbook/7` still answers with the ready file

#### Scenario: A long route's first file

- **WHEN** a phone asks for a roadbook that has no file yet and making it takes longer than 20 seconds
- **THEN** the answer is 202 `{"id", "state": "refreshing"}` before a gateway gives up, the list shows `refreshing` and `ready: false`, and once it is made `GET /roadbook/<id>` answers 200 with the file

#### Scenario: The rider taps refresh

- **WHEN** the phone sends `POST /roadbook/7/refresh` for an outdated roadbook
- **THEN** the server answers 202 `{"id": 7, "state": "refreshing"}` and makes the file in the background; when it is done the list shows `current` with a new stamp, and `GET /roadbook/7` with the old stamp in `If-None-Match` answers 200 with the new file

#### Scenario: A ride is dated soon

- **WHEN** a phone lists a library in which an outdated roadbook has a ride three days away, and another has none
- **THEN** the first is `refreshing` in the answer and the second is `outdated`

#### Scenario: A refresh fails

- **WHEN** the refresh of a roadbook fails
- **THEN** its state is `failed` with the reason, its ready file is still served, and the rider's next tap tries again

#### Scenario: The phone checks for a newer version

- **WHEN** a phone holding stamp `a1b2` for roadbook 7 asks for `/roadbook/7` with `If-None-Match: "a1b2"` and `a1b2` is the stamp of the ready file
- **THEN** the server answers 304

#### Scenario: Another rider's roadbook

- **WHEN** a rider asks for a roadbook number that exists only in another rider's library
- **THEN** the answer is 404, as if it did not exist

### Requirement: Routes for the phone

The server SHALL give a rider's phone a motorcycle route with `POST /route`, so a phone with a server needs no routing service of its own: the host's Valhalla (`VALHALLA_URL`, else the public server) answers and stays private. It SHALL need a rider's token (401 otherwise), refuse other methods (405) and a body over 2 KiB (413), and answer at most 30 routes a minute to a rider (429 with `Retry-After`; a Go To asks for three, the way back one every half minute). The request SHALL carry two to five `locations` (`lat`, `lon`, and for a place `heading` 0 to 360 and `heading_tolerance` 0 to 180), optionally `costing` `"motorcycle"` (the only one offered), `costing_options.motorcycle` with `use_highways` (0 to 1) and `shortest` (a boolean), and `alternates` (0 to 2). The server SHALL rebuild the request for Valhalla from these fields alone, never pass the body on, and answer 400 for anything else (another costing or option, `exclude_polygons`, directions options, a place off the globe); a rider's token SHALL NOT reach any other Valhalla service. The answer SHALL be `{trip, alternates?}` as Valhalla gives it; a place Valhalla refuses (no road between the places) SHALL be answered 422 `no_route`, and a Valhalla that is down or silent 502. `/health` SHALL say `route: true`, so a phone can tell a server with routes from an older one.

#### Scenario: A phone asks for three ways

- **WHEN** a rider's phone sends `POST /route` three times with `use_highways` 1, 0 and `shortest`
- **THEN** each is answered with Valhalla's trip, and the Valhalla server of the host is not reachable from the phone

#### Scenario: Not a way into Valhalla

- **WHEN** a request carries `costing: "auto"`, an unknown motorcycle option, or more than five places
- **THEN** it is answered 400 and nothing is sent to Valhalla

### Requirement: The road under a rider

The server SHALL answer `POST /trace` so a phone riding with no roadbook finds the limit of the road under it from the host's Valhalla. It SHALL need a rider's token, refuse other methods (405) and a body over 2 KiB (413), and answer at most 30 a minute to a rider (429). The request SHALL carry `shape`, two to twelve positions (`lat`, `lon`); the server SHALL build the rest of the map-matching request itself (motorcycle, the limit, road class, density, names, country and state), so that nothing else of the body reaches Valhalla. The answer SHALL be `{edges, admins}`; positions Valhalla refuses SHALL be answered 422, a Valhalla that is down 502.

#### Scenario: A free ride

- **WHEN** a rider's phone sends its last six positions to `POST /trace`
- **THEN** it gets the edges of the road with their limit and the country, and only the positions were the phone's

### Requirement: Roadbooks pushed to the server

A rider who plans on a library kept elsewhere SHALL be able to send a roadbook file to their server: `PUT /roadbooks` with their token and the roadbook file as the body, up to 5 MiB, at most 10 a minute. The server SHALL refuse a body that is not JSON (400), not a `motoride-roadbook` version 1 file with a name and a line of at least two points (400), or too large (413), and SHALL add the file to that rider's own library as a roadbook of theirs (a roadbook number like any other, no separate store, listed by `listSavedRoadbooks` and counted in the settings' `savedRoadbooks` with the others): the line cut into one leg per pair of waypoints at the file's waypoints (a line that ends where it starts is a round trip that lists its start once), the waypoints (kept as coordinates, so routing the roadbook again goes through the same places), the cameras, the distance and the riding time. The speed limits, countries and roundabouts SHALL NOT be taken from the file: they are traced on the server's own map when the file is made for the phone, and planned stops are left to a refresh. A file that says which roadbook it is (`origin`: number and name) SHALL replace the earlier push of the same roadbook, keeping the earlier version in the roadbook's versions; any other SHALL be told by its name; an unchanged file SHALL change nothing. The file served for a roadbook so added SHALL keep the `origin` and the name it was sent with (not the number it got in this library). At most 100 sent roadbooks SHALL be kept in a library (409 beyond). The answer SHALL give the roadbook's number, the version stamp of the file the phone will download, and whether it replaced an earlier copy. Roadbooks that an older server kept as files in a `pushed` folder SHALL be brought into the rider's library once, the folder renamed `pushed.imported`. A rider SHALL never see another rider's roadbooks. The terminal (`rides export <id> --push`) and the `exportGpx` tool (`push`) SHALL send a saved ride to `RIDE_REMOTE_URL` with `RIDE_REMOTE_TOKEN` as a roadbook file of the line, the waypoints and the cameras, without tracing the speed limits, looking up land use or asking for road signs (the server does that on its own map), writing only the GPX locally, and say plainly when either is missing or the server refuses the token; on a server, where the library is already there, the tool SHALL refuse.

#### Scenario: A rider plans locally and pushes

- **WHEN** a rider with a local library runs `rides export 7 --push` with their server and token set
- **THEN** the roadbook is a row of the rider's library on the server, the phone enrolled with the same rider lists it under its number, and pushing it again unchanged gives the same roadbook and the same version stamp

#### Scenario: A push is a roadbook like the others

- **WHEN** a rider has pushed a roadbook and then asks the server to `refreshRoadbook` or `deleteRoadbook` it, or the phone to download or refresh it
- **THEN** it behaves as a roadbook planned on the server, with its limits traced on the server's map
- **AND** the library listing includes it among the rider's roadbooks (`listSavedRoadbooks`, under `roadbooks`), and the settings count it among the saved roadbooks (`rideSettings`)

#### Scenario: Another rider's library

- **WHEN** a second rider lists roadbooks or asks for the first rider's roadbook number
- **THEN** the list is empty of it and the number answers 404

### Requirement: The tools over HTTP

`npm run serve` SHALL serve the MCP tools over HTTP (the Streamable HTTP transport) at `/mcp`, with a health check at `/health`, on `RIDE_SERVER_HOST` and `RIDE_SERVER_PORT` (default 127.0.0.1:8788; TLS belongs to the proxy in front). Every request to `/mcp` SHALL carry `Authorization: Bearer <token>`; a missing, unknown, suspended or removed token SHALL be answered 401 with `WWW-Authenticate: Bearer` and reach nothing. Each MCP session SHALL be one rider's, over their library, holding that rider's routes, preferences and start point as the stdio server does; a session SHALL be reachable only with its rider's token, and any other token SHALL be answered as if the session did not exist. A rider suspended or removed SHALL be shut out of an open session at once. A rider SHALL have at most 20 open sessions and the server 200, and a rider who opens one more SHALL have the session unused longest closed to make room (chat assistants open a session for each conversation and do not close it), while the server limit SHALL be answered 429 with `Retry-After`; a session idle for 30 minutes SHALL be closed; a rider SHALL be limited to 300 requests a minute (429 with `Retry-After`); a request body over 1 MiB SHALL be refused (413).

#### Scenario: Two riders, one server

- **WHEN** two riders connect with their own tokens and list their roadbooks
- **THEN** each gets only their own, and neither can open the other's session

#### Scenario: Typed results over HTTP

- **WHEN** a rider's client lists the tools over HTTP and calls one
- **THEN** the listing carries the same `outputSchema` as over stdio and the result's `structuredContent` matches it (spec mcp-server, "Typed results")

#### Scenario: The same names over HTTP

- **WHEN** a rider's client calls `saveRoadbook` or `exportGpx` over HTTP
- **THEN** the result carries `roadbookId` and the input takes `roadbookId`, as over stdio (spec mcp-server, "Typed results")

### Requirement: Files stay in the rider's folder

On the server, every path a tool reads or writes SHALL be inside the rider's own folder (`data/tenants/<id>/`): exports go to its `exports/` by default, a relative path is taken from there, and an absolute path elsewhere, a path with `..` or a path with `~` SHALL be refused with a message saying files stay inside the rider's folder. This SHALL cover the GPX, Markdown and map exports, the track given to a review and the route file given to an import. The place-name state that depends on a rider's start point SHALL be that rider's own while their request is served.

#### Scenario: A path that leaves the folder

- **WHEN** a rider asks `exportGpx` to write `../../escape.gpx` or `/tmp/x.gpx`
- **THEN** the call fails with "files stay inside your own folder" and nothing is written

### Requirement: Run as a container

The system SHALL be runnable as one container image (`Dockerfile`) whose only state is one data volume (`RIDE_DATA_DIR=/data`): it SHALL run as an ordinary user, answer a health check, start `npm run serve` by default and run the administration inside (`node src/admin.ts`). A compose file with Caddy in front SHALL expose only `/mcp` and `/health` over HTTPS and nothing of the administration, and a NixOS module SHALL run the same image with Caddy, an `agent-motoride-admin` command and a nightly backup of which a number are kept. The image SHALL be built and started in every change that can break it, and published on a release as `latest` and by version.

#### Scenario: A rider added inside the container

- **WHEN** the administrator runs `admin add` inside the running container
- **THEN** the rider's token opens a session through the proxy, and the data stays in the volume

### Requirement: Choose a library from the terminal

The terminal commands and the stdio MCP server SHALL use a tenant's library when `RIDE_TENANT=<id>` is set, so that the administrator can look into a library, and SHALL fail with a clear message for an unknown identifier.

#### Scenario: Look into a library

- **WHEN** `RIDE_TENANT=<id> npm run rides -- roadbooks` runs
- **THEN** it lists that tenant's roadbooks

### Requirement: Recorded rides uploaded to the library

A rider SHALL be able to send a ride recorded on their phone to their server: `PUT /rides/<id>` with their token and the GPX as the body (gzip allowed with `Content-Encoding: gzip`), `<id>` being the phone's id for the ride (letters, digits, `.`, `_`, `-`, at most 120 characters). The server SHALL refuse a body that is not a GPX with at least two time-stamped track points (400), a bad id (400) or a body over 25 MiB (413), at most 10 a minute, and at most 200 rides in a library (409 beyond). It SHALL keep the ride in that rider's own library (a table, the GPX compressed) with its start and end, distance, number of points and name. A ride whose GPX header says which roadbook it followed (`origin`: app, number, name) SHALL be linked to that roadbook when it is in the library; a ride with no roadbook (free-roaming) SHALL be kept all the same. The same id with the same content SHALL change nothing (200); with other content it SHALL replace the ride (200); a new one gets 201. `GET /rides` SHALL list the rider's rides, each with its id, name (the roadbook's name from the header, else the title), start, end and upload time (ISO 8601), distance in kilometres, points, roadbook, size in bytes and, when the header has them, state, climb and peak leans; `GET /rides/<id>` return the GPX, and `DELETE /rides/<id>` remove it from the server only. A rider SHALL never see another rider's rides. Nothing is sent unless the rider asks.

#### Scenario: Retry after a lost answer

- **WHEN** the phone sends a ride twice with the same id and file
- **THEN** the library holds one ride
- **AND** the second answer is 200, the first was 201

#### Scenario: Free-roaming ride

- **WHEN** a ride with no roadbook in its header is sent
- **THEN** it is stored with no roadbook link and listed with the others

### Requirement: Read the telemetry of a recorded ride

The MCP tools `getRecordedRide` and `exportRecordedRideGpx` SHALL read the original uploaded GPX from the authenticated rider's own library, whether or not a roadbook exists, without modifying, rerouting or publishing the track. They SHALL accept the exact recording id, a unique partial id or name, or default to the latest recording, and fail clearly for an unknown or ambiguous selector. No start point is required.

`getRecordedRide` SHALL return the ride metadata, time and distance, the recorded sensor coverage and extrema with sample indices and timestamps, including lean (positive left, negative right), lateral g, braking g (positive braking, negative acceleration), GPS speed (m/s) and turn rate (rad/s). Missing readings SHALL remain null rather than zero. Lean and lateral g are the phone's calculated estimates, not direct roll measurements or evidence of a skid. The original points SHALL be available in chronological order through an optional offset and limit (zero by default, at most 200); the summary SHALL cover the whole track.

The tool SHALL additionally return a separate GPS-path equilibrium-lean reanalysis (method `gps-course-v1`), its supported/low-speed/unavailable counts and directional peaks; each paged point SHALL expose the separate estimate and quality, and whether an available original angle differs by more than 15 degrees. The estimate SHALL use centered course change and recorded speed, reject poor/implausible fixes and gaps, and never substitute for the original reading. Neither the raw GPX nor its hash SHALL change. A GPS estimate is not a measurement of actual roll and cannot establish a skid.

`exportRecordedRideGpx` SHALL return the original GPX text in bounded chunks (at most 32768 UTF-16 code units, with the next offset or null when complete), without cutting a surrogate pair, with the same recording id and content hash on every chunk so a client can detect replacement of the ride. Concatenating the chunks SHALL preserve the uploaded GPX, including unknown extensions. The tools SHALL return data rather than a path on the server, so remote MCP clients can read it. Both SHALL be read-only and use the same tenant storage as the phone's existing `GET /rides/<id>`. The terminal library commands SHALL provide the same summary and original GPX. These are post-ride library actions, not tools for the API route planner.

#### Scenario: An uploaded free ride with motion data

- **WHEN** a rider asks for the last recorded free ride with lean and braking readings
- **THEN** `getRecordedRide` provides the full-track summary and can return bounded pages of GPS and sensor samples, with the sign and units of the original readings
- **AND** `exportRecordedRideGpx` returns the exact original track in contiguous chunks, independent of a roadbook

#### Scenario: Missing readings and private recordings

- **WHEN** an older recorded GPX has no motion readings, or another rider asks for the recording
- **THEN** missing values and extrema are null, and a recording outside the calling rider's library is not found.
