import axios, { AxiosRequestConfig, AxiosResponse } from "axios";
import {
    buildURL,
    getHeaders,
    parseLooseJSON,
    USER_AGENT,
} from "bgutils-js/utils";
import type {
    IBotguardClientSideBgChallenge,
    WebPoSignalOutput,
} from "bgutils-js/shared-types";
import { BotGuardClient } from "bgutils-js/botguard";
import { WebPoMinter } from "bgutils-js/webpo";
import http from "node:http";
import https, { Agent } from "node:https";
import { ProxyAgent } from "proxy-agent";
import { JSDOM } from "jsdom";
import { Innertube, Context as InnertubeContext } from "youtubei.js";
import { strerror } from "./utils.ts";

interface PotContext {
    fetch: typeof fetch;
    globalObj: typeof globalThis;
}

interface YoutubeSessionData {
    poToken: string;
    contentBinding: string;
    expiresAt: Date;
}

const SUPPORTED_PROXY_PROTOCOLS = new Set([
    "http:",
    "https:",
    "socks:",
    "socks4:",
    "socks4a:",
    "socks5:",
    "socks5h:",
]);

// YouTube's homepage response headers can exceed Node's 16 KiB default. Axios
// does not expose `maxHeaderSize`, so use a small transport shim to pass it to
// the underlying request. The custom transport still uses the configured
// http(s) agent, including proxy agents.
const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;
const MAX_REDIRECTS = 5;
const bgTransport = {
    request(options: any, callback: any) {
        options.maxHeaderSize = MAX_RESPONSE_HEADER_BYTES;
        return (options.protocol === "https:" ? https : http).request(
            options,
            callback,
        );
    },
};

export class InvalidProxyError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options);
        this.name = "InvalidProxyError";
    }
}

export interface YoutubeSessionDataCaches {
    [contentBinding: string]: YoutubeSessionData;
}

class Logger {
    readonly debug: (msg: string) => void;
    readonly log: (msg: string) => void;
    readonly warn: (msg: string) => void;
    readonly error: (msg: string) => void;

    constructor(shouldLog = true) {
        if (shouldLog) {
            this.debug = (msg: string) => {
                console.debug(msg);
            };
            this.log = (msg: string) => {
                console.log(msg);
            };
        } else {
            this.debug = this.log = () => {};
        }
        this.warn = (msg: string) => {
            console.warn(msg);
        };
        this.error = (msg: string) => {
            console.error(msg);
        };
    }
}

class ProxySpec {
    public proxyUrl?: URL;
    public sourceAddress?: string;
    public disableTlsVerification: boolean = false;
    public readonly ipFamily?: number;
    constructor({ sourceAddress, disableTlsVerification }: Partial<ProxySpec>) {
        this.sourceAddress = sourceAddress;
        this.disableTlsVerification = disableTlsVerification || false;
        if (!this.sourceAddress) {
            this.ipFamily = undefined;
        } else {
            this.ipFamily = this.sourceAddress?.includes(":") ? 6 : 4;
        }
    }

    public get proxy(): string | undefined {
        return this.proxyUrl?.href;
    }

    public set proxy(newProxy: string | undefined) {
        if (newProxy) {
            // Normalize and sanitize the proxy URL
            let proxyUrl: URL;
            try {
                proxyUrl = new URL(newProxy);
            } catch {
                newProxy = `http://${newProxy}`;
                try {
                    proxyUrl = new URL(newProxy);
                } catch (e) {
                    throw new InvalidProxyError(
                        `Invalid proxy URL: ${newProxy}`,
                        { cause: e },
                    );
                }
            }
            if (!SUPPORTED_PROXY_PROTOCOLS.has(proxyUrl.protocol)) {
                throw new InvalidProxyError(
                    `Unsupported proxy protocol: ${proxyUrl.protocol}`,
                );
            }
            this.proxyUrl = proxyUrl;
        }
    }

    public asDispatcher(
        this: Readonly<this>,
        logger: Logger,
    ): Agent | undefined {
        const { proxyUrl, sourceAddress, disableTlsVerification } = this;
        if (!proxyUrl) {
            return new Agent({
                localAddress: sourceAddress,
                family: this.ipFamily,
                rejectUnauthorized: !disableTlsVerification,
            });
        }
        // Proxy must be a string as long as the URL is truthy
        const pxyStr = this.proxy!;
        const { password } = proxyUrl;

        const loggedProxy = password
            ? pxyStr.replace(password, "****")
            : pxyStr;

        logger.log(`Using proxy: ${loggedProxy}`);
        try {
            return new ProxyAgent({
                getProxyForUrl: () => pxyStr,
                localAddress: sourceAddress,
                family: this.ipFamily,
                rejectUnauthorized: !disableTlsVerification,
            });
        } catch (e) {
            throw new Error(`Failed to create proxy agent for ${loggedProxy}`, {
                cause: e,
            });
        }
    }
}

class CacheSpec {
    constructor(
        public pxySpec: ProxySpec,
        public ip: string | null,
    ) {}
    public get key(): string {
        return JSON.stringify(
            this.ip || [this.pxySpec.proxy, this.pxySpec.sourceAddress],
        );
    }
}

type TokenMinter = {
    expiry: Date;
    integrityToken: string;
    minter: WebPoMinter;
};

type MinterCache = Map<string, TokenMinter>;

export type ChallengeData = {
    interpreterUrl: {
        privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: string;
    };
    interpreterHash: string;
    program: string;
    globalName: string;
    clientExperimentsStateBlob: string;
};

export class SessionManager {
    // hardcoded API key that has been used by youtube for years
    private static readonly REQUEST_KEY = "O43z0dpjhgX20SCx4KAo";
    private static hasDom = false;
    private _minterCache: MinterCache = new Map();
    private TOKEN_TTL_HOURS: number;
    private logger: Logger;

    constructor(
        shouldLog = true,
        // This needs to be reworked as POTs are IP-bound
        private youtubeSessionDataCaches?: YoutubeSessionDataCaches,
    ) {
        this.logger = new Logger(shouldLog);
        this.TOKEN_TTL_HOURS = process.env.TOKEN_TTL
            ? parseInt(process.env.TOKEN_TTL)
            : 6;
        if (!SessionManager.hasDom) {
            const dom = new JSDOM(
                '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
                {
                    url: "https://www.youtube.com/",
                    referrer: "https://www.youtube.com/",
                    resources: { userAgent: USER_AGENT },
                },
            );

            Object.assign(globalThis, {
                window: dom.window,
                document: dom.window.document,
                location: dom.window.location,
                origin: dom.window.origin,
            });

            if (!Reflect.has(globalThis, "navigator")) {
                Object.defineProperty(globalThis, "navigator", {
                    value: dom.window.navigator,
                });
            }
            SessionManager.hasDom = true;
        }
    }

    public invalidateCaches() {
        this.setYoutubeSessionDataCaches();
        this._minterCache.clear();
    }

    public invalidateIT() {
        this._minterCache.forEach((minterCache) => {
            minterCache.expiry = new Date(0);
        });
    }

    public cleanupCaches() {
        for (const contentBinding in this.youtubeSessionDataCaches) {
            const sessionData = this.youtubeSessionDataCaches[contentBinding];
            if (sessionData && new Date() > sessionData.expiresAt)
                delete this.youtubeSessionDataCaches[contentBinding];
        }
    }

    public getYoutubeSessionDataCaches(cleanup = false) {
        if (cleanup) this.cleanupCaches();
        return this.youtubeSessionDataCaches;
    }

    public setYoutubeSessionDataCaches(
        youtubeSessionData?: YoutubeSessionDataCaches,
    ) {
        this.youtubeSessionDataCaches = youtubeSessionData;
    }

    public get minterCache(): MinterCache {
        return this._minterCache;
    }

    // PATCH(unstem 2026-08): fetch the YT homepage (through the caller's
    // proxy) and extract a self-consistent (ytcfg, ytAtN challenge) pair.
    // Injects yt.config_ into the BotGuard global object so the snapshot
    // sees EVENT_ID. Returns undefined on any failure (caller falls back).
    private async getChallengeFromHomepage(
        potCtx: PotContext,
    ): Promise<ChallengeData | undefined> {
        try {
            const pageResponse = await potCtx.fetch("https://www.youtube.com", {
                method: "GET",
                headers: {
                    accept: "*/*",
                    "accept-language": "en-US,en;q=0.7",
                    "user-agent": USER_AGENT,
                },
            });
            const pageHtml: string = await pageResponse.text();

            const ytcfgMatch = pageHtml.match(/ytcfg\.set\(({.+?})\);/s);
            if (ytcfgMatch) {
                const ytObj = { config_: JSON.parse(ytcfgMatch[1] as string) };
                const g: any = globalThis as any;
                g.yt = ytObj; // BotGuard reads yt.config_.EVENT_ID
                if (g.window) g.window.yt = ytObj;
            } else {
                this.logger.warn(
                    "homepage-challenge: no ytcfg found (EVENT_ID missing)",
                );
            }

            const attMatch = pageHtml.match(
                /window\.ytAtN\(\s*({[\s\S]*?})\s*\)/,
            );
            if (!attMatch) {
                this.logger.warn(
                    "homepage-challenge: no ytAtN challenge in page",
                );
                return undefined;
            }
            const attData: any = parseLooseJSON(attMatch[1] as string);
            const bgChallenge = attData?.R?.bgChallenge;
            if (!bgChallenge?.program || !bgChallenge?.interpreterUrl) {
                this.logger.warn(
                    "homepage-challenge: ytAtN payload missing bgChallenge",
                );
                return undefined;
            }
            this.logger.debug("Using challenge from the homepage (patched)");
            return bgChallenge as ChallengeData;
        } catch (e) {
            // Surface the underlying cause: the wrapper error only says the
            // retries were exhausted, which hides whether the request was
            // rate limited, rejected by the proxy, or failed at the TLS layer.
            this.logger.warn(
                `homepage-challenge: failed (${strerror(e?.cause ?? e)}), falling back`,
            );
            return undefined;
        }
    }

    private async getDescrambledChallenge(
        potCtx: PotContext,
        challenge?: ChallengeData,
        innertubeContext?: InnertubeContext,
    ): Promise<IBotguardClientSideBgChallenge> {
        try {
            // PATCH(unstem 2026-08): always mint from the homepage's
            // (ytcfg, ytAtN) pair — plugin-passed challenges lack their
            // page's ytcfg/EVENT_ID and /att/get tokens are rejected.
            challenge =
                (await this.getChallengeFromHomepage(potCtx)) ?? challenge;
            if (!challenge) {
                this.logger.debug(
                    "Using challenge from /att/get (legacy fallback)",
                );
                const attGetResponse = await potCtx.fetch(
                    "https://www.youtube.com/youtubei/v1/att/get?prettyPrint=false",
                    {
                        method: "POST",
                        headers: {
                            ...getHeaders(),
                            "Content-Type": "application/json",
                        },
                        body: JSON.stringify({
                            context: innertubeContext || {
                                client: {
                                    clientName: "WEB",
                                    clientVersion: "2.20260817.01.00",
                                },
                            },
                            engagementType: "ENGAGEMENT_TYPE_UNBOUND",
                        }),
                    },
                );
                const attestation = await attGetResponse.json();
                if (!attestation)
                    throw new Error("Failed to get challenge from /att/get");
                challenge = attestation.bgChallenge as ChallengeData;
            } else {
                this.logger.debug("Using challenge from the webpage");
            }
            const { program, globalName, interpreterHash } = challenge;
            const { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue } =
                challenge.interpreterUrl;
            const interpreterJSResponse = await potCtx.fetch(
                `https:${privateDoNotAccessOrElseTrustedResourceUrlWrappedValue}`,
            );
            const interpreterJS = await interpreterJSResponse.text();
            return {
                program,
                globalName,
                interpreterHash,
                interpreterJavascript: {
                    privateDoNotAccessOrElseSafeScriptWrappedValue:
                        interpreterJS,
                },
                interpreterUrl: {
                    privateDoNotAccessOrElseTrustedResourceUrlWrappedValue,
                },
            };
        } catch (e) {
            throw new Error("Could not get BotGuard challenge", { cause: e });
        }
    }

    private async generateTokenMinter(
        cacheSpec: CacheSpec,
        potCtx: PotContext,
        challenge?: ChallengeData,
        innertubeContext?: InnertubeContext,
    ): Promise<TokenMinter> {
        const descrambledChallenge = await this.getDescrambledChallenge(
            potCtx,
            challenge,
            innertubeContext,
        );

        const { program, globalName } = descrambledChallenge;
        const interpreterJavascript =
            descrambledChallenge.interpreterJavascript
                ?.privateDoNotAccessOrElseSafeScriptWrappedValue;

        if (interpreterJavascript) {
            new Function(interpreterJavascript)();
        } else throw new Error("Could not load VM");

        let bgClient: BotGuardClient;
        try {
            bgClient = await BotGuardClient.create({
                program,
                globalName,
                globalObject: potCtx.globalObj,
            });
        } catch (e) {
            throw new Error(`Failed to create BG client.`, { cause: e });
        }
        try {
            const webPoSignalOutput: WebPoSignalOutput = [];
            const botguardResponse = await bgClient.snapshot({
                webPoSignalOutput,
            });
            const integrityTokenResp = await potCtx.fetch(
                buildURL("GenerateIT"),
                {
                    method: "POST",
                    headers: getHeaders(),
                    body: JSON.stringify([
                        SessionManager.REQUEST_KEY,
                        botguardResponse,
                    ]),
                },
            );

            const [
                integrityToken,
                estimatedTtlSecs,
                mintRefreshThreshold,
                websafeFallbackToken,
            ] = (await integrityTokenResp.json()) as [
                string,
                number,
                number,
                string,
            ];

            const integrityTokenData = {
                integrityToken,
                estimatedTtlSecs,
                mintRefreshThreshold,
                websafeFallbackToken,
            };

            if (!integrityToken)
                throw new Error(
                    `Unexpected empty integrity token, response: ${JSON.stringify(integrityTokenData)}`,
                );
            this.logger.debug(
                `Generated IntegrityToken: ${JSON.stringify(integrityTokenData)}`,
            );

            const tokenMinter: TokenMinter = {
                expiry: new Date(Date.now() + estimatedTtlSecs * 1000),
                integrityToken,
                minter: await WebPoMinter.create(
                    integrityTokenData,
                    webPoSignalOutput,
                ),
            };
            this._minterCache.set(cacheSpec.key, tokenMinter);
            return tokenMinter;
        } catch (e) {
            throw new Error(`Failed to generate an integrity token.`, {
                cause: e,
            });
        }
    }

    private async tryMintPOT(
        contentBinding: string,
        tokenMinter: TokenMinter,
    ): Promise<YoutubeSessionData> {
        this.logger.log(`Generating POT for ${contentBinding}`);
        try {
            const poToken =
                await tokenMinter.minter.mintAsWebsafeString(contentBinding);
            if (poToken) {
                this.logger.log(`poToken: ${poToken}`);
                const youtubeSessionData: YoutubeSessionData = {
                    contentBinding,
                    poToken,
                    expiresAt: new Date(
                        Date.now() + this.TOKEN_TTL_HOURS * 60 * 60 * 1000,
                    ),
                };
                if (this.youtubeSessionDataCaches)
                    this.youtubeSessionDataCaches[contentBinding] =
                        youtubeSessionData;
                return youtubeSessionData;
            } else throw new Error("Unexpected empty POT");
        } catch (e) {
            throw new Error(
                `Failed to mint POT for ${contentBinding}: ${e.message}`,
                { cause: e },
            );
        }
    }

    private getFetch(
        proxySpec: ProxySpec,
        maxRetries: number,
        intervalMs: number,
    ): PotContext["fetch"] {
        const { logger } = this;
        return async (url: any, options: any): Promise<any> => {
            const method = (options?.method || "GET").toUpperCase();
            for (let attempts = 1; attempts <= maxRetries; attempts++) {
                try {
                    const axiosOpt: AxiosRequestConfig = {
                        headers: options?.headers,
                        params: options?.params,
                        httpsAgent: proxySpec.asDispatcher(logger),
                        transport: bgTransport,
                        proxy: false,
                        // Redirects are followed below so the custom transport
                        // can keep applying maxHeaderSize to every hop.
                        validateStatus: (status) =>
                            status >= 200 && status < 400,
                    };
                    let currentUrl = String(url);
                    let response: AxiosResponse;
                    for (let redirects = 0; ; redirects++) {
                        response = await axios.request({
                            ...axiosOpt,
                            url: currentUrl,
                            method,
                            data: method === "GET" ? undefined : options?.body,
                        });
                        if (response.status < 300 || response.status >= 400) {
                            break;
                        }
                        const location = response.headers?.location;
                        if (!location) {
                            throw new Error(
                                `Redirect response from ${currentUrl} is missing a Location header`,
                            );
                        }
                        if (redirects >= MAX_REDIRECTS) {
                            throw new Error(
                                `Too many redirects fetching ${url}`,
                            );
                        }
                        currentUrl = new URL(
                            String(location),
                            currentUrl,
                        ).toString();
                    }

                    return {
                        ok: response.status >= 200 && response.status < 300,
                        status: response.status,
                        json: async () => response.data,
                        text: async () =>
                            typeof response.data === "string"
                                ? response.data
                                : JSON.stringify(response.data),
                    };
                } catch (e) {
                    if (attempts >= maxRetries)
                        throw new Error(
                            `Error reaching ${method} ${url}: All ${attempts} retries failed.`,
                            { cause: e },
                        );
                    await new Promise((resolve) =>
                        setTimeout(resolve, intervalMs),
                    );
                }
            }
        };
    }

    async generatePoToken(
        contentBinding: string | undefined,
        proxy: string = "",
        bypassCache = false,
        sourceAddress: string | undefined = undefined,
        disableTlsVerification: boolean = false,
        challenge: ChallengeData | undefined = undefined,
        innertubeContext?: InnertubeContext,
    ): Promise<YoutubeSessionData> {
        this.cleanupCaches();

        const pxySpec = new ProxySpec({
            sourceAddress,
            disableTlsVerification,
        });
        if (proxy) {
            pxySpec.proxy = proxy;
        } else {
            pxySpec.proxy =
                process.env.HTTPS_PROXY ||
                process.env.HTTP_PROXY ||
                process.env.ALL_PROXY;
        }

        const cacheSpec = new CacheSpec(
            pxySpec,
            innertubeContext?.client.remoteHost || null,
        );

        const bgFetch = this.getFetch(pxySpec, 3, 5000);
        let innertube: Innertube | undefined = undefined;
        if (!contentBinding && innertubeContext) {
            this.logger.warn(
                "No content binding provided, using the one from the supplied Innertube context...",
            );
            contentBinding = innertubeContext.client.visitorData;
        }

        if (!contentBinding) {
            this.logger.warn(
                "No content binding provided, generating visitor data via Innertube...",
            );
            innertube = await Innertube.create({
                retrieve_player: false,
                fetch: bgFetch,
            });
            contentBinding = innertube.session.context.client.visitorData;
        }

        if (!contentBinding) throw new Error("Unable to generate visitor data");

        if (!innertubeContext) innertubeContext = innertube?.session.context;

        const potCtx: PotContext = {
            fetch: bgFetch,
            globalObj: globalThis,
        };

        if (!bypassCache) {
            if (this.youtubeSessionDataCaches) {
                const sessionData =
                    this.youtubeSessionDataCaches[contentBinding];
                if (sessionData) {
                    this.logger.log(
                        `POT for ${contentBinding} still fresh, returning cached token`,
                    );
                    return sessionData;
                }
            }
            let tokenMinter = this._minterCache.get(cacheSpec.key);
            if (tokenMinter) {
                // Replace minter if expired
                if (new Date() >= tokenMinter.expiry) {
                    this.logger.log("POT minter expired, getting a new one");
                    tokenMinter = await this.generateTokenMinter(
                        cacheSpec,
                        potCtx,
                        challenge,
                        innertubeContext,
                    );
                }
                return await this.tryMintPOT(contentBinding, tokenMinter);
            }
        }

        const tokenMinter = await this.generateTokenMinter(
            cacheSpec,
            potCtx,
            challenge,
            innertubeContext,
        );
        return await this.tryMintPOT(contentBinding, tokenMinter);
    }
}
