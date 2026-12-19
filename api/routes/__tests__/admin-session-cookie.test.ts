import { afterEach, expect, it, jest } from "@jest/globals";
import { getIronSession } from "iron-session";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";

afterEach(() => { jest.restoreAllMocks(); });

it.each(["", ".example.test"])("round-trips the admin cookie with domain %j", async domain => {
  jest.replaceProperty(process, "env", {
    NODE_ENV: "production",
    SECRET_COOKIE_PASSWORD: "synthetic-bridge-session-test-password",
    ADMIN_COOKIE_DOMAIN: domain,
  });
  // The bridge reads its cookie settings at module initialization.
  await jest.isolateModulesAsync(async () => {
    const { sessionOptions } = await import("lib/session");
    const user = { adminId: "example", sessionId: "test", address: "0x" + "11".repeat(20), name: "Test" };
    const req = new IncomingMessage(new Socket());
    const res = new ServerResponse(req);
    const session = await getIronSession(req, res, sessionOptions);
    session.user = user;
    await session.save();

    const cookies = res.getHeader("set-cookie");
    if (!Array.isArray(cookies)) throw new Error("Missing Set-Cookie");
    const [pair, ...attributes] = cookies[0].split("; ");
    expect(pair).toMatch(/^syscoin-bridge-admin=.+/);
    expect(attributes).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));
    expect(attributes.filter(value => value.startsWith("Domain="))).toEqual(domain ? [`Domain=${domain}`] : []);

    const next = new IncomingMessage(new Socket());
    next.headers.cookie = pair;
    const restored = await getIronSession(next, new ServerResponse(next), sessionOptions);
    expect(restored.user).toEqual(user);
  });
});
