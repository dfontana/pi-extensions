import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import notify from "./index.ts";

type Handler = (...args: any[]) => unknown;
type Mode = "tui" | "rpc" | "json" | "print";

function bind() {
    const handlers = new Map<string, Handler>();
    const pi = {
        on(event: string, handler: Handler) {
            handlers.set(event, handler);
        },
    } as unknown as ExtensionAPI;
    notify(pi);
    return handlers;
}

function withNotifyEnvironment(overrides: Partial<Record<"KITTY_WINDOW_ID" | "TMUX", string>> = {}): () => void {
    const names = ["KITTY_WINDOW_ID", "TMUX"] as const;
    const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    for (const name of names) {
        const value = overrides[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
    return () => {
        for (const name of names) {
            const value = previous[name];
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    };
}

async function captureStdout(run: () => Promise<void>): Promise<string[]> {
    const writes: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
        return true;
    }) as typeof process.stdout.write;
    try {
        await run();
    } finally {
        process.stdout.write = originalWrite;
    }
    return writes;
}

describe("notify", () => {
    test("registers readiness on agent_settled instead of agent_end", () => {
        const restore = withNotifyEnvironment();
        try {
            const handlers = bind();
            assert.ok(handlers.has("agent_settled"));
            assert.equal(handlers.has("agent_end"), false);
        } finally {
            restore();
        }
    });

    test("writes the appropriate OSC notification on TUI agent_settled without ringing the bell", async () => {
        const cases: Array<{
            name: string;
            env: Partial<Record<"KITTY_WINDOW_ID" | "TMUX", string>>;
            expected: string[];
        }> = [
            {
                name: "default OSC 777",
                env: {},
                expected: ["\x1b]777;notify;Pi;Ready for input\x07"],
            },
            {
                name: "Kitty OSC 99",
                env: { KITTY_WINDOW_ID: "42" },
                expected: [
                    "\x1b]99;i=1:d=0;Pi\x1b\\",
                    "\x1b]99;i=1:p=body;Ready for input\x1b\\",
                ],
            },
            {
                name: "tmux-wrapped OSC 777",
                env: { TMUX: "/tmp/tmux-1000/default,123,0" },
                expected: ["\x1bPtmux;\x1b\x1b]777;notify;Pi;Ready for input\x07\x1b\\"],
            },
            {
                name: "tmux-wrapped Kitty OSC 99",
                env: { KITTY_WINDOW_ID: "42", TMUX: "/tmp/tmux-1000/default,123,0" },
                expected: [
                    "\x1bPtmux;\x1b\x1b]99;i=1:d=0;Pi\x1b\x1b\\\x1b\\",
                    "\x1bPtmux;\x1b\x1b]99;i=1:p=body;Ready for input\x1b\x1b\\\x1b\\",
                ],
            },
        ];

        for (const { name, env, expected } of cases) {
            const restore = withNotifyEnvironment(env);
            try {
                const handlers = bind();
                const settled = handlers.get("agent_settled");
                assert.ok(settled);

                const writes = await captureStdout(async () => {
                    await settled({ type: "agent_settled" }, { mode: "tui" });
                });

                assert.deepEqual(writes, expected, name);
            } finally {
                restore();
            }
        }
    });

    test("does not write terminal notifications in non-TUI modes", async () => {
        const restore = withNotifyEnvironment();
        try {
            for (const mode of ["rpc", "json", "print"] as const satisfies readonly Mode[]) {
                const handlers = bind();
                const settled = handlers.get("agent_settled");
                assert.ok(settled);

                const writes = await captureStdout(async () => {
                    await settled({ type: "agent_settled" }, { mode });
                });

                assert.deepEqual(writes, [], `${mode} should not write terminal output`);
            }
        } finally {
            restore();
        }
    });
});
