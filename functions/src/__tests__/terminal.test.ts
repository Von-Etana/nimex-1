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
            onRequest: (_optsOrHandler: any, maybeHandler?: any) =>
                typeof _optsOrHandler === "function" ? _optsOrHandler : maybeHandler,
        },
        config: () => ({}),
    };
});

jest.mock("firebase-functions/params", () => ({
    defineSecret: (name: string) => ({ value: () => process.env[name] || "" }),
}));

jest.mock("firebase-admin", () => ({
    apps: [{}],
    app: () => ({ firestore: () => ({}) }),
    initializeApp: () => ({ firestore: () => ({}) }),
    firestore: () => ({}),
}));

import {
    getTerminalRates,
    createTerminalShipment,
    quickTerminalShipment,
    trackTerminalShipment,
    getTerminalCarriers,
} from "../terminal";

describe("Terminal Africa Cloud Functions auth & mock behavior", () => {
    const originalKey = process.env.TERMINAL_SECRET_KEY;

    beforeEach(() => {
        delete process.env.TERMINAL_SECRET_KEY;
    });

    afterAll(() => {
        if (originalKey !== undefined) {
            process.env.TERMINAL_SECRET_KEY = originalKey;
        }
    });

    it("rejects unauthenticated requests on all 5 callables", async () => {
        const unauthReq = { auth: null, data: {} };

        await expect((getTerminalRates as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((createTerminalShipment as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((quickTerminalShipment as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((trackTerminalShipment as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((getTerminalCarriers as any)(unauthReq)).rejects.toMatchObject({ code: "unauthenticated" });
    });

    it("allows authenticated requests on getTerminalRates and getTerminalCarriers", async () => {
        const ratesRes = await (getTerminalRates as any)({
            auth: { uid: "user_123" },
            data: {
                pickup_address: { city: "Lagos", state: "Lagos", country: "NG" },
                delivery_address: { city: "Abuja", state: "FCT", country: "NG" },
                parcels: [{ weight: 1 }],
            },
        });
        expect(ratesRes.success).toBe(true);
        expect(Array.isArray(ratesRes.data.rates)).toBe(true);
        expect(ratesRes.data.rates.length).toBeGreaterThan(0);

        const carriersRes = await (getTerminalCarriers as any)({
            auth: { uid: "user_123" },
            data: {},
        });
        expect(carriersRes.success).toBe(true);
        expect(Array.isArray(carriersRes.data)).toBe(true);
    });

    it("allows authenticated requests on createTerminalShipment and trackTerminalShipment", async () => {
        const shipRes = await (createTerminalShipment as any)({
            auth: { uid: "user_123" },
            data: { shipmentId: "ship_1", rateId: "rate_mock_dhl" },
        });
        expect(shipRes.success).toBe(true);
        expect(shipRes.data.tracking_number).toContain("TRK-MOCK-");

        const trackRes = await (trackTerminalShipment as any)({
            auth: { uid: "user_123" },
            data: { shipmentId: "ship_1" },
        });
        expect(trackRes.success).toBe(true);
        expect(trackRes.data.status).toBe("in_transit");
    });
});
