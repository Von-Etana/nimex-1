const mockPost = jest.fn();
const mockGet = jest.fn();

jest.mock("axios", () => {
    class AxiosError extends Error {
        response?: { status?: number; data?: any };
        constructor(message: string, status?: number, data?: any) {
            super(message);
            this.response = { status, data };
        }
    }
    return {
        __esModule: true,
        AxiosError,
        default: {
            create: jest.fn(() => ({
                post: mockPost,
                get: mockGet,
            })),
        },
    };
});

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

const mockDeliveryUpdate = jest.fn().mockResolvedValue(undefined);
const mockOrderUpdate = jest.fn().mockResolvedValue(undefined);
const mockHistoryAdd = jest.fn().mockResolvedValue({ id: "hist_1" });
const mockDeliveryGet = jest.fn().mockResolvedValue({
    exists: true,
    data: () => ({ order_id: "ord_123", delivery_status: "in_transit" }),
});

jest.mock("firebase-admin", () => ({
    apps: [{}],
    app: () => ({
        firestore: () => ({
            collection: (name: string) => {
                if (name === "deliveries") {
                    return {
                        doc: () => ({ get: mockDeliveryGet, update: mockDeliveryUpdate }),
                    };
                }
                if (name === "orders") {
                    return { doc: () => ({ update: mockOrderUpdate }) };
                }
                if (name === "delivery_status_history") {
                    return { add: mockHistoryAdd };
                }
                return {};
            },
        }),
    }),
    initializeApp: () => ({}),
    firestore: {
        FieldValue: { serverTimestamp: () => "SERVER_TS" },
    },
}));

import { AxiosError } from "axios";
import {
    getGiglPrice,
    trackGiglShipment,
    createGiglDropoff,
    syncGiglDeliveryStatus,
    mapGiglStatusToDeliveryStatus,
    __resetGiglTokenCacheForTests,
} from "../gigl";

describe("GIGL Logistics Cloud Functions", () => {
    const origEmail = process.env.GIGL_EMAIL;
    const origPassword = process.env.GIGL_PASSWORD;

    beforeEach(() => {
        jest.clearAllMocks();
        __resetGiglTokenCacheForTests();
        process.env.GIGL_EMAIL = "test@nimex.ng";
        process.env.GIGL_PASSWORD = "secret";
    });

    afterAll(() => {
        if (origEmail === undefined) delete process.env.GIGL_EMAIL;
        else process.env.GIGL_EMAIL = origEmail;
        if (origPassword === undefined) delete process.env.GIGL_PASSWORD;
        else process.env.GIGL_PASSWORD = origPassword;
    });

    it("rejects unauthenticated callers on all 4 GIGL callables", async () => {
        const unauth = { auth: null, data: {} };
        await expect((getGiglPrice as any)(unauth)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((trackGiglShipment as any)(unauth)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((createGiglDropoff as any)(unauth)).rejects.toMatchObject({ code: "unauthenticated" });
        await expect((syncGiglDeliveryStatus as any)(unauth)).rejects.toMatchObject({ code: "unauthenticated" });
    });

    it("caches the GIGL login token across consecutive calls", async () => {
        mockPost
            .mockResolvedValueOnce({ data: { data: { "access-token": "tok_cached_1" } } }) // /login
            .mockResolvedValueOnce({ data: { data: { GrandTotal: 8621.5, DeliveryPrice: 7300 } } }) // /price/v3 #1
            .mockResolvedValueOnce({ data: { data: { GrandTotal: 4100 } } }); // /price/v3 #2

        const req = {
            auth: { uid: "buyer_1" },
            data: {
                sender: { fullName: "Vendor", phone: "0801", city: "Lagos", state: "Lagos" },
                receiver: { fullName: "Buyer", phone: "0802", city: "Abuja", state: "FCT" },
                items: [{ ItemName: "Watch", Quantity: 1, Weight: 1, Value: 15000 }],
            },
        };

        const r1 = await (getGiglPrice as any)(req);
        const r2 = await (getGiglPrice as any)(req);

        expect(r1.success).toBe(true);
        expect(r1.data.amount).toBe(8621.5);
        expect(r2.data.amount).toBe(4100);
        // Only 1 /login call + 2 /price/v3 calls = 3 total post calls
        expect(mockPost).toHaveBeenCalledTimes(3);
        expect(mockPost.mock.calls[0][0]).toBe("/login");
        expect(mockPost.mock.calls[1][1].ShipmentItems[0].ShipmentType).toBe(1);
        expect(typeof mockPost.mock.calls[1][1].SenderAddress).toBe("string");
    });

    it("retries once with a fresh token on HTTP 401", async () => {
        mockPost
            .mockResolvedValueOnce({ data: { data: { "access-token": "tok_expired" } } })
            .mockResolvedValueOnce({ data: { data: { "access-token": "tok_fresh" } } });

        mockGet
            .mockRejectedValueOnce(new (AxiosError as any)("Unauthorized", 401, { message: "Expired" }))
            .mockResolvedValueOnce({ data: { data: { Status: "In Transit" } } });

        const res = await (trackGiglShipment as any)({
            auth: { uid: "buyer_1" },
            data: { waybill: "GIGL-12345" },
        });

        expect(res.success).toBe(true);
        expect(mockPost).toHaveBeenCalledTimes(2); // Initial login + refresh login
        expect(mockGet).toHaveBeenCalledTimes(2);
    });

    it("maps GIGL tracking statuses to NIMEX delivery statuses accurately", () => {
        expect(mapGiglStatusToDeliveryStatus("Shipment Delivered")).toBe("delivered");
        expect(mapGiglStatusToDeliveryStatus("Out for Delivery")).toBe("out_for_delivery");
        expect(mapGiglStatusToDeliveryStatus("Departed Lagos Hub - In Transit")).toBe("in_transit");
        expect(mapGiglStatusToDeliveryStatus("Cancelled by Sender")).toBe("cancelled");
        expect(mapGiglStatusToDeliveryStatus("Delivery Failed")).toBe("failed");
    });

    it("syncs GIGL tracking status into Firestore deliveries, history, and orders", async () => {
        mockPost.mockResolvedValueOnce({ data: { data: { "access-token": "tok_sync" } } });
        mockGet.mockResolvedValueOnce({
            data: {
                data: {
                    MobileShipmentTrackings: [
                        { Status: "Delivered", Location: "Wuse II, Abuja", StatusDescription: "Delivered to recipient" },
                    ],
                },
            },
        });

        const res = await (syncGiglDeliveryStatus as any)({
            auth: { uid: "buyer_1" },
            data: { deliveryId: "del_1", waybill: "GIGL-999" },
        });

        expect(res.success).toBe(true);
        expect(res.data.mappedStatus).toBe("delivered");
        expect(mockDeliveryUpdate).toHaveBeenCalledWith(expect.objectContaining({ delivery_status: "delivered" }));
        expect(mockHistoryAdd).toHaveBeenCalledTimes(1);
        expect(mockOrderUpdate).toHaveBeenCalledWith(expect.objectContaining({ status: "delivered" }));
    });
});
