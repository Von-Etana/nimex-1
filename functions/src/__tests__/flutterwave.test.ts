jest.mock("firebase-functions", () => {
    class HttpsError extends Error {
        code: string;
        constructor(code: string, message: string) {
            super(message);
            this.code = code;
        }
    }
    return {
        https: {
            HttpsError,
            onCall: (_optsOrHandler: any, maybeHandler?: any) =>
                typeof _optsOrHandler === "function" ? _optsOrHandler : maybeHandler,
        },
        config: () => ({}),
    };
});

jest.mock("firebase-admin", () => ({
    apps: [{}],
    app: () => ({ firestore: () => ({}) }),
    initializeApp: () => ({ firestore: () => ({}) }),
    firestore: Object.assign(() => ({}), {
        FieldValue: { serverTimestamp: () => "SERVER_TS" },
    }),
}));

import {
    initializeFlutterwavePayment,
    verifyFlutterwavePayment,
    createFlutterwaveVirtualAccount,
    createFlutterwaveSubaccount,
    getFlutterwaveBankList,
    resolveFlutterwaveAccount,
} from "../flutterwave";

describe("Flutterwave Cloud Functions authentication guards", () => {
    it("rejects unauthenticated callers on all 6 payment/account callables", async () => {
        const unauthReq = { auth: null, data: {} };

        await expect((initializeFlutterwavePayment as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((verifyFlutterwavePayment as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((createFlutterwaveVirtualAccount as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((createFlutterwaveSubaccount as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((getFlutterwaveBankList as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((resolveFlutterwaveAccount as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
    });

    it("validates required inputs after authentication", async () => {
        const authReq = { auth: { uid: "vendor_1" }, data: {} };

        await expect((initializeFlutterwavePayment as any)(authReq)).rejects.toMatchObject({ code: "invalid-argument" });
        await expect((verifyFlutterwavePayment as any)(authReq)).rejects.toMatchObject({ code: "invalid-argument" });
        await expect((createFlutterwaveVirtualAccount as any)(authReq)).rejects.toMatchObject({ code: "invalid-argument" });
        await expect((createFlutterwaveSubaccount as any)(authReq)).rejects.toMatchObject({ code: "invalid-argument" });
        await expect((resolveFlutterwaveAccount as any)(authReq)).rejects.toMatchObject({ code: "invalid-argument" });
    });
});
