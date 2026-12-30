// Headers between the web proxy (apps/web) and the API (P1-12). Pure: constants only.
//
// The web proxy sends the API two headers so the API can rate-limit each visitor separately. The API reads the client
// address from the second header ONLY when the first one carries the shared secret (constant-time comparison), so a
// visitor who sends `x-ps-client-ip` straight to the API, or through the proxy, cannot choose the address that is
// counted. Neither header is ever logged or echoed.

/** Carries `PROXY_SHARED_SECRET`. The proxy sets it on every upstream request and drops any value the visitor sent. */
export const PROXY_SECRET_HEADER = "x-ps-proxy-secret";

/** The visitor's address as the proxy determined it (never taken from a header the visitor can write). */
export const CLIENT_IP_HEADER = "x-ps-client-ip";
