import { expect } from "chai";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { isCallException } from "ethers";
import { MultiUrlJsonRpcProvider } from "../src/provider.js";

describe("MultiUrlJsonRpcProvider", () => {
  const tx = { to: "0x0000000000000000000000000000000000000001", data: "0x" };
  const servers: Server[] = [];

  /** Starts a JSON-RPC server which gives the same response to every request */
  async function getEndpoint(response: object): Promise<{ url: string; type: "remote"; requests: () => number }> {
    let requests = 0;
    const server = createServer(async (req, res) => {
      requests++;
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const { id } = JSON.parse(Buffer.concat(chunks).toString());
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...response }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, type: "remote", requests: () => requests };
  }

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  it("throws reverts with their data, without trying the next endpoint", async () => {
    const reverts = await getEndpoint({ error: { code: 3, message: "execution reverted", data: "0x556f1830" } });
    const next = await getEndpoint({ result: "0x01" });
    const provider = new MultiUrlJsonRpcProvider([reverts, next]);

    const error = await provider.call(tx).catch((e) => e);
    expect(isCallException(error) && error.data).to.equal("0x556f1830");
    expect(next.requests()).to.equal(0);
  });

  it("falls back to the next endpoint on any other error", async () => {
    const fails = await getEndpoint({ error: { code: -32000, message: "missing trie node" } });
    const next = await getEndpoint({ result: "0x01" });
    const provider = new MultiUrlJsonRpcProvider([fails, next]);

    expect(await provider.call(tx)).to.equal("0x01");
  });
});
