import { ethers } from "ethers";
import resolverAbi from "./abi/resolverAbi.json" with { type: "json" };
import { Content, NotFoundError, EnsResolverError } from "./types.js";
import { decodeContentHash, isEmpty, decodeDnsLink, decodeContent } from "./utils/index.js";
import memoize from "memoizee";

const domainsCacheMs = 5 * 60 * 1000;

/**
 * ENS Universal Resolver, the entry point to resolve both ENSv1 and ENSv2 names.
 * It is a proxy owned by the ENS DAO, so its address does not change on upgrades
 */
const universalResolverAddress = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
export const universalResolverAbi = [
  "function resolve(bytes name, bytes data) view returns (bytes result, address resolver)",
  "error ResolverNotFound(bytes name)",
  "error ResolverNotContract(bytes name, address resolver)",
  "error UnsupportedResolverProfile(bytes4 selector)",
  "error ResolverError(bytes errorData)",
  "error UnreachableName(bytes name)"
];
const resolverInterface = new ethers.Interface(resolverAbi);

export const mainnetJsonRpc = "http://execution.mainnet.dncore.dappnode:8545";

/**
 * Caches obtaining and validating an eth client
 * Caches the domains by domain and provider instance
 */
export function ResolveDomainWithCache(): (domain: string) => Promise<Content> {
  const _resolveDomain = memoize(resolveDomain, {
    promise: true,
    maxAge: domainsCacheMs
  });
  return async function (domain: string): Promise<Content> {
    const provider = new ethers.JsonRpcProvider(mainnetJsonRpc); // TODO: review
    return _resolveDomain(domain, provider);
  };
}

/**
 * Resolves a request for an ENS domain iterating over various methods
 * - `.eth` domains: Resolve with mainnet
 * - else: throw Error
 * @param domain
 * @returns content object
 */
export async function resolveDomain(domain: string, provider: ethers.Provider): Promise<Content> {
  // `contentHash` Main method
  const contentHash = await readRecord(domain, provider, "contenthash");
  if (contentHash && !isEmpty(contentHash)) return decodeContentHash(contentHash);

  // `text` Deprecated but it preserved for compatibility
  const dnsLink = await readRecord(domain, provider, "text", ["dnslink"]);
  if (dnsLink && !isEmpty(dnsLink)) return decodeDnsLink(dnsLink);

  // `content` Legacy
  const content = await readRecord(domain, provider, "content");
  if (content && !isEmpty(content)) return decodeContent(content);

  throw new NotFoundError("content not configured", { domain });
}

// Utils

/**
 * Reads a record of an ENS domain through the Universal Resolver
 *
 * @returns record value, or null if the domain's resolver does not support this record
 */
async function readRecord(
  domain: string,
  provider: ethers.Provider,
  record: "contenthash" | "text" | "content",
  args: string[] = []
): Promise<string | null> {
  const universalResolver = new ethers.Contract(universalResolverAddress, universalResolverAbi, provider);
  const data = resolverInterface.encodeFunctionData(record, [ethers.namehash(domain), ...args]);

  try {
    const { result } = await universalResolver.resolve(ethers.dnsEncode(domain, 255), data, { enableCcipRead: true });
    return resolverInterface.decodeFunctionResult(record, result)[0];
  } catch (e) {
    switch (e.revert?.name) {
      case "ResolverNotFound":
      case "ResolverNotContract":
        throw new EnsResolverError("resolver not found", { domain });

      case "UnsupportedResolverProfile":
        return null;

      case "ResolverError": {
        const errorData: string = e.revert.args.errorData;
        // Old resolvers revert without data on unknown methods. Offchain resolvers
        // may fail with any error for `content`, since it predates them
        if (errorData === "0x" || record === "content") return null;
        // The name is still in ENSv1 and has no resolver there
        if (universalResolver.interface.parseError(errorData)?.name === "UnreachableName")
          throw new EnsResolverError("resolver not found", { domain });
      }
    }
    throw e;
  }
}
