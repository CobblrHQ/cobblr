// How long the api keeps a connection nobody is using (#10030).
//
// Node closes one after 5 s, and it checks its timers before it reads the
// network: when the api was busy for longer than that, a connection whose next
// request had already arrived was closed with the request unread, and the
// caller got a broken connection instead of an answer. A proxy in front has the
// same race on every request it sends as the 5 s run out, since it keeps its own
// idle connections longer (Caddy two minutes, Traefik ninety seconds). The side
// that sends requests must be the one that lets go first, so the api outlasts
// both.
import type { Server } from "node:http";

export const IDLE_CONNECTION_MS = 130_000;

export function keepIdleConnections<S extends Server>(server: S): S {
  server.keepAliveTimeout = IDLE_CONNECTION_MS;
  return server;
}
