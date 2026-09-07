#!/usr/bin/env node
// pullmd-cli.js — CLI wrapper for PullMD MCP server
// Usage: node pullmd-cli.js fetch <url> [max_length]

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const serverPath = readFileSync(new URL("./server.js", import.meta.url), "utf8");
const serverDir = new URL(".", import.meta.url).pathname;

const args = process.argv.slice(2);
const command = args[0];
const url = args[1];
const maxLength = parseInt(args[2]) || 20000;

if (!command || !url) {
    console.error("Usage: node pullmd-cli.js fetch <url> [max_length]");
    process.exit(1);
}

const server = spawn("node", [`${serverDir}server.js`], {
    stdio: ["pipe", "pipe", "pipe"],
});

let buffer = "";
let requestId = 1;

function sendRequest(method, params) {
    return new Promise((resolve, reject) => {
        const id = requestId++;
        const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });
        server.stdin.write(msg + "\n");

        const timeout = setTimeout(() => {
            reject(new Error(`Request ${id} timed out`));
        }, 60000);

        function onStdout(data) {
            buffer += data.toString();
            // MCP uses newline-delimited JSON
            const lines = buffer.split("\n");
            buffer = lines.pop(); // keep incomplete line in buffer

            for (const line of lines) {
                if (!line.trim()) continue;
                try {
                    const msg = JSON.parse(line);
                    if (msg.id === id) {
                        clearTimeout(timeout);
                        resolve(msg);
                        return;
                    }
                } catch {}
            }
        }

        server.stdout.on("data", onStdout);
        server.stderr.on("data", (d) => console.error(d.toString()));
    });
}

async function main() {
    try {
        // Initialize
        await sendRequest("initialize", {
            protocolVersion: "2024-11-05",
            capabilities: {},
            client: { name: "pullmd-cli", version: "1.0.0" },
        });

        await sendRequest("notifications/initialized", {});

        // Call the tool
        const result = await sendRequest("tools/call", {
            name: "pullmd_fetch",
            arguments: { url, max_length: maxLength },
        });

        const text = result.result?.content?.[0]?.text || "No content returned";
        console.log(text);
    } catch (err) {
        console.error(`Error: ${err.message}`);
        process.exit(1);
    } finally {
        server.kill();
    }
}

main();
