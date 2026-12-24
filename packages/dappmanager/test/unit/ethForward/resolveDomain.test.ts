import "mocha";
import { expect } from "chai";
import sinon from "sinon";
import { ethers } from "ethers";
import { resolveDomain, universalResolverAbi } from "../../../src/api/middlewares/ethForward/resolveDomain.js";

describe("ethForward > resolveDomain", () => {
  const domain = "example.eth";
  const ipfsHash = "Qmdojo8KAsZu7XTkETYwSiZMCjdUa58YNZCUKmsZ21i8gV";
  const swarmHash = "42ac3c26c60ffb14882d3e7fa401e791a069ef589f8d365dde7f241f1e67b095";
  const universalResolver = new ethers.Interface(universalResolverAbi);
  const unreachableName = universalResolver.encodeErrorResult("UnreachableName", [ethers.dnsEncode(domain)]);
  // error HttpError(uint16 status, string message)
  const httpError = ethers.id("HttpError(uint16,string)").slice(0, 10);

  type RecordResponse = { type: string; value: string } | { error: string; args: string[] };
  const reverts = (error: string, ...args: string[]): RecordResponse => ({ error, args });

  /** Provider which answers calls to the Universal Resolver with the given records */
  function getProvider(records: Record<"contenthash" | "text" | "content", RecordResponse>): ethers.Provider {
    const responses: Record<string, RecordResponse> = {
      [ethers.id("contenthash(bytes32)").slice(0, 10)]: records.contenthash,
      [ethers.id("text(bytes32,string)").slice(0, 10)]: records.text,
      [ethers.id("content(bytes32)").slice(0, 10)]: records.content
    };
    const provider = new ethers.JsonRpcProvider("http://localhost:0", "mainnet", { staticNetwork: true });
    sinon.stub(provider, "call").callsFake(async (tx) => {
      const [name, data] = universalResolver.decodeFunctionData("resolve", String(tx.data));
      expect(name).to.equal(ethers.dnsEncode(domain));
      const response = responses[data.slice(0, 10)];
      if ("error" in response)
        throw ethers.makeError("execution reverted", "CALL_EXCEPTION", {
          action: "call",
          data: universalResolver.encodeErrorResult(response.error, response.args),
          reason: null,
          transaction: { to: String(tx.to), data: String(tx.data) },
          invocation: null,
          revert: null
        });
      const result = ethers.AbiCoder.defaultAbiCoder().encode([response.type], [response.value]);
      return universalResolver.encodeFunctionResult("resolve", [result, ethers.ZeroAddress]);
    });
    return provider;
  }

  async function getErrorCode(provider: ethers.Provider): Promise<string> {
    return resolveDomain(domain, provider).then(
      () => "did not reject",
      (e) => e.code
    );
  }

  it("falls back to the dnslink text record on resolvers without contenthash", async () => {
    const provider = getProvider({
      contenthash: reverts("ResolverError", "0x"),
      text: { type: "string", value: `/ipfs/${ipfsHash}` },
      content: { type: "bytes32", value: `0x${swarmHash}` }
    });
    expect(await resolveDomain(domain, provider)).to.deep.equal({ location: "ipfs", hash: ipfsHash });
  });

  it("falls back to the legacy content record", async () => {
    const provider = getProvider({
      contenthash: { type: "bytes", value: "0x" },
      text: { type: "string", value: "" },
      content: { type: "bytes32", value: `0x${swarmHash}` }
    });
    expect(await resolveDomain(domain, provider)).to.deep.equal({ location: "swarm", hash: swarmHash });
  });

  it("returns not found when no content is configured", async () => {
    for (const content of [
      reverts("UnsupportedResolverProfile", "0x2dff6941"),
      reverts("ResolverError", "0x"),
      reverts("ResolverError", httpError)
    ]) {
      const provider = getProvider({
        contenthash: { type: "bytes", value: "0x" },
        text: { type: "string", value: "" },
        content
      });
      expect(await getErrorCode(provider)).to.equal("NOTFOUND");
    }
  });

  it("returns resolver not found for names without a resolver", async () => {
    for (const error of [
      reverts("ResolverNotFound", ethers.dnsEncode(domain)),
      reverts("ResolverError", unreachableName)
    ]) {
      const provider = getProvider({ contenthash: error, text: error, content: error });
      expect(await getErrorCode(provider)).to.equal("RESOLVERNOTFOUND");
    }
  });

  it("does not fall back to older records when contenthash can not be fetched", async () => {
    const provider = getProvider({
      contenthash: reverts("ResolverError", httpError),
      text: { type: "string", value: `/ipfs/${ipfsHash}` },
      content: { type: "bytes32", value: `0x${swarmHash}` }
    });
    expect(await getErrorCode(provider)).to.equal("CALL_EXCEPTION");
  });
});
