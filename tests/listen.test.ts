// A new listen address is checked before it is saved: on this machine, a valid port, free or the current one.
import { expect, test } from "bun:test";
import { checkListen } from "../src/server/listen";

const active = { host: "0.0.0.0", port: 7350 };

test("addresses that would leave the server without its web UI are refused", async () => {
  expect(await checkListen("0.0.0.0x", 7350, active)).toMatchObject({ ok: false, error: expect.stringContaining("not an address") });
  expect(await checkListen("203.0.113.7", 7350, active)).toMatchObject({ ok: false, error: expect.stringContaining("not an address of this machine") });
  expect(await checkListen("0.0.0.0", 99999, active)).toMatchObject({ ok: false, error: expect.stringContaining("1 to 65535") });
  const taken = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  try {
    expect(await checkListen("127.0.0.1", taken.port, active)).toMatchObject({ ok: false, error: expect.stringContaining("already in use") });
  } finally {
    taken.stop(true);
  }
});

test("this machine's addresses, a free port or the current one, pass; loopback is told apart", async () => {
  expect(await checkListen("0.0.0.0", 7350, active)).toEqual({ ok: true, loopback: false, url: "http://0.0.0.0:7350" });
  expect(await checkListen("127.0.0.1", 7350, active)).toMatchObject({ ok: true, loopback: true });
  expect(await checkListen("localhost", 7350, active)).toMatchObject({ ok: true, loopback: true });
  const free = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = free.port;
  free.stop(true);
  expect(await checkListen("127.0.0.1", port, active)).toMatchObject({ ok: true, url: `http://127.0.0.1:${port}` });
});
