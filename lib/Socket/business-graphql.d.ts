export const FACEBOOK_GRAPHQL_ENDPOINT: string;
export function isFacebookGraphQLAuthError(error: any): boolean;
export function makeSilentNonceRequest(): any;
export function makeAccessTokenRequest(nonce: string): any;
export function parseAccessTokenResponse(node: any): {
    token: string;
    actorId: string;
};
export function makeBusinessGraphQLClient(deps: any): {
    getAccessToken(): Promise<{
        token: string;
        actorId: string;
    }>;
    invalidateAccessToken(token: any): void;
    executeCatalogMutation<T = any>(docId: string, input: any): Promise<T>;
};
