import * as functions from "firebase-functions";
import axios, { AxiosError } from "axios";
import { defineSecret } from "firebase-functions/params";

const giglEmail = defineSecret("GIGL_EMAIL");
const giglPassword = defineSecret("GIGL_PASSWORD");
const giglOptions = { secrets: [giglEmail, giglPassword] };

const baseUrl = () =>
    process.env.GIGL_BASE_URL || "https://dev-thirdpartynode.theagilitysystems.com";

const messageFor = (error: unknown) => {
    if (error instanceof AxiosError) {
        const body = error.response?.data;
        if (typeof body === "object" && body?.message) return String(body.message);
        if (error.response?.status) return `GIGL request failed (HTTP ${error.response.status}).`;
        return error.message;
    }
    return error instanceof Error ? error.message : "GIGL request failed.";
};

const requireAuth = (request: any) => {
    if (!request.auth?.uid) {
        throw new functions.https.HttpsError("unauthenticated", "You must be signed in to use delivery services.");
    }
};

const api = axios.create({
    baseURL: baseUrl(),
    timeout: 15000,
    headers: { "Content-Type": "application/json" },
});

const login = async () => {
    const email = process.env.GIGL_EMAIL;
    const password = process.env.GIGL_PASSWORD;
    if (!email || !password) {
        throw new functions.https.HttpsError("failed-precondition", "GIGL credentials are not configured.");
    }
    const response = await api.post("/login", { email, password });
    const payload = response.data?.data || response.data || {};
    const token = payload["access-token"] || payload.accessToken || payload.access_token || payload.token;
    if (!token) throw new Error("GIGL login response did not include an access token.");
    return String(token);
};

const normalizeLocation = (address: any) => ({
    Address: [address.addressLine1, address.addressLine2, address.city, address.state]
        .filter(Boolean)
        .join(", "),
    Name: address.fullName,
    PhoneNumber: address.phone,
});

/** Price a shipment using the documented GIGL Price V3 endpoint. */
export const getGiglPrice = functions.https.onCall(giglOptions, async (request) => {
    requireAuth(request);
    const data = request.data || {};
    if (!data.sender || !data.receiver || !Array.isArray(data.items) || data.items.length === 0) {
        throw new functions.https.HttpsError("invalid-argument", "sender, receiver and at least one item are required.");
    }

    try {
        const token = await login();
        const response = await api.post("/price/v3", {
            SenderAddress: data.senderAddress || normalizeLocation(data.sender),
            ReceiverAddress: data.receiverAddress || normalizeLocation(data.receiver),
            SenderStationId: data.senderStationId,
            ReceiverStationId: data.receiverStationId,
            IsPriorityShipment: data.deliveryType === "express" || data.deliveryType === "same_day",
            VehicleType: data.vehicleType ?? 1,
            SenderLocation: data.senderLocation || normalizeLocation(data.sender),
            ReceiverLocation: data.receiverLocation || normalizeLocation(data.receiver),
            PickUpOptions: data.pickUpOptions ?? 0,
            ShipmentItems: data.items,
        }, { headers: { "access-token": token } });

        const payload = response.data?.data || response.data;
        const rawAmount = payload?.price ?? payload?.Price ?? payload?.amount ?? payload?.Amount ?? payload?.total;
        const amount = Number(rawAmount);
        if (!Number.isFinite(amount)) throw new Error("GIGL price response did not include a numeric amount.");
        return { success: true, data: { amount, currency: "NGN", raw: payload } };
    } catch (error) {
        console.error("GIGL price error", messageFor(error));
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError("internal", messageFor(error));
    }
});

/** Track a GIGL shipment by waybill using the documented mobile endpoint. */
export const trackGiglShipment = functions.https.onCall(giglOptions, async (request) => {
    requireAuth(request);
    const waybill = String(request.data?.waybill || "").trim();
    if (!waybill) throw new functions.https.HttpsError("invalid-argument", "waybill is required.");

    try {
        const token = await login();
        const response = await api.get("/track/mobileShipment", {
            params: { Waybill: waybill },
            headers: { "access-token": token },
        });
        return { success: true, data: response.data?.data || response.data };
    } catch (error) {
        console.error("GIGL tracking error", messageFor(error));
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError("internal", messageFor(error));
    }
});

/** Create a drop-off shipment using the documented GIGL endpoint. */
export const createGiglDropoff = functions.https.onCall(giglOptions, async (request) => {
    requireAuth(request);
    const data = request.data || {};
    if (!data.senderDetails || !data.receiverDetails || !data.shipmentDetails || !Array.isArray(data.items) || data.items.length === 0) {
        throw new functions.https.HttpsError("invalid-argument", "senderDetails, receiverDetails, shipmentDetails and items are required.");
    }

    try {
        const token = await login();
        const response = await api.post("/create/dropOff", {
            TempCode: data.tempCode,
            SenderDetails: data.senderDetails,
            ReceiverDetails: data.receiverDetails,
            ShipmentDetails: data.shipmentDetails,
            ShipmentItems: data.items,
        }, { headers: { "access-token": token } });
        return { success: true, data: response.data?.data || response.data };
    } catch (error) {
        console.error("GIGL create drop-off error", messageFor(error));
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError("internal", messageFor(error));
    }
});
