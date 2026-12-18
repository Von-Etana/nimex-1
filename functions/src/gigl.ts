import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import axios, { AxiosError, AxiosInstance } from "axios";
import { defineSecret } from "firebase-functions/params";

const app = admin.apps.length ? admin.app() : admin.initializeApp();
const db = app.firestore();

const giglEmail = defineSecret("GIGL_EMAIL");
const giglPassword = defineSecret("GIGL_PASSWORD");
const giglOptions = { secrets: [giglEmail, giglPassword] };

const PRODUCTION_BASE_URL = "https://thirdpartynode.theagilitysystems.com";
const TOKEN_TTL_MS = 45 * 60 * 1000; // 45 minutes

let cachedToken: string | null = null;
let cachedTokenExpiresAt = 0;

export const __resetGiglTokenCacheForTests = () => {
    cachedToken = null;
    cachedTokenExpiresAt = 0;
};

const baseUrl = () =>
    (process.env.GIGL_BASE_URL || PRODUCTION_BASE_URL).trim().replace(/\/+$/, "");

const createApiClient = (): AxiosInstance =>
    axios.create({
        baseURL: baseUrl(),
        timeout: 15000,
        headers: { "Content-Type": "application/json" },
    });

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

const login = async (forceRefresh = false): Promise<string> => {
    if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiresAt) {
        return cachedToken;
    }

    const email = (process.env.GIGL_EMAIL || "").trim();
    const password = (process.env.GIGL_PASSWORD || "").trim();
    if (!email || !password) {
        throw new functions.https.HttpsError("failed-precondition", "GIGL credentials are not configured.");
    }

    const api = createApiClient();
    const response = await api.post("/login", { email, password });
    const payload = response.data?.data || response.data || {};
    const token = payload["access-token"] || payload.accessToken || payload.access_token || payload.token;
    if (!token) throw new Error("GIGL login response did not include an access token.");

    cachedToken = String(token);
    cachedTokenExpiresAt = Date.now() + TOKEN_TTL_MS;
    return cachedToken;
};

/** Executes a GIGL API call with cached token and automatic single retry on HTTP 401. */
const withGiglToken = async <T>(fn: (api: AxiosInstance, token: string) => Promise<T>): Promise<T> => {
    const api = createApiClient();
    const token = await login(false);
    try {
        return await fn(api, token);
    } catch (error) {
        if (error instanceof AxiosError && error.response?.status === 401) {
            const freshToken = await login(true);
            return await fn(api, freshToken);
        }
        throw error;
    }
};

const STATE_COORDS_AND_STATIONS: Record<string, { stationId: number; Latitude: number; Longitude: number }> = {
    lagos: { stationId: 4, Latitude: 6.5244, Longitude: 3.3792 },
    abuja: { stationId: 1, Latitude: 9.0765, Longitude: 7.3986 },
    fct: { stationId: 1, Latitude: 9.0765, Longitude: 7.3986 },
    "federal capital territory": { stationId: 1, Latitude: 9.0765, Longitude: 7.3986 },
    rivers: { stationId: 2, Latitude: 4.8156, Longitude: 7.0498 },
    "port harcourt": { stationId: 2, Latitude: 4.8156, Longitude: 7.0498 },
    oyo: { stationId: 6, Latitude: 7.3775, Longitude: 3.9470 },
    ibadan: { stationId: 6, Latitude: 7.3775, Longitude: 3.9470 },
    kano: { stationId: 7, Latitude: 12.0022, Longitude: 8.5920 },
    enugu: { stationId: 8, Latitude: 6.4584, Longitude: 7.5464 },
    kaduna: { stationId: 9, Latitude: 10.5105, Longitude: 7.4165 },
    ogun: { stationId: 10, Latitude: 7.1475, Longitude: 3.3619 },
    edo: { stationId: 5, Latitude: 6.3350, Longitude: 5.6037 },
    delta: { stationId: 11, Latitude: 5.5167, Longitude: 5.7500 },
    anambra: { stationId: 12, Latitude: 6.2209, Longitude: 7.0706 },
};

const lookupStateGeo = (address: any) => {
    const stateKey = String(address?.state || "").toLowerCase().replace(/\s+state$/i, "").trim();
    const cityKey = String(address?.city || "").toLowerCase().trim();
    return STATE_COORDS_AND_STATIONS[stateKey] || STATE_COORDS_AND_STATIONS[cityKey] || STATE_COORDS_AND_STATIONS.lagos;
};

const formatAddressString = (address: any): string => {
    if (typeof address === "string") return address;
    return [address?.addressLine1, address?.addressLine2, address?.city, address?.state]
        .filter(Boolean)
        .join(", ") || "Lagos, Nigeria";
};

const normalizeGeoLocation = (address: any, explicit?: any) => {
    if (explicit && typeof explicit.Latitude === "number" && typeof explicit.Longitude === "number") {
        return { Latitude: explicit.Latitude, Longitude: explicit.Longitude };
    }
    if (typeof address?.lat === "number" && typeof address?.lng === "number") {
        return { Latitude: address.lat, Longitude: address.lng };
    }
    const geo = lookupStateGeo(address);
    return { Latitude: geo.Latitude, Longitude: geo.Longitude };
};

const normalizeShipmentItems = (items: any[]) =>
    items.map((item) => ({
        ItemName: item.ItemName || item.name || item.description || "Package",
        Description: item.Description || item.description || item.ItemName || "Package",
        Quantity: Number(item.Quantity ?? item.quantity ?? 1) || 1,
        Weight: Number(item.Weight ?? item.weight ?? 1) || 1,
        Value: Number(item.Value ?? item.value ?? 0) || 0,
        ShipmentType: Number(item.ShipmentType ?? item.shipmentType ?? 1),
        SpecialPackageId: Number(item.SpecialPackageId ?? 0),
        IsVolumetric: Boolean(item.IsVolumetric ?? false),
    }));

export const mapGiglStatusToDeliveryStatus = (rawStatus: string): string => {
    const normalized = String(rawStatus || "").toLowerCase().trim();
    if (normalized.includes("cancel")) {
        return "cancelled";
    }
    if (normalized.includes("fail") || normalized.includes("return") || normalized.includes("undeliver")) {
        return "failed";
    }
    if (normalized.includes("out for delivery") || normalized.includes("out_for_delivery") || normalized.includes("dispatch")) {
        return "out_for_delivery";
    }
    if (normalized.includes("deliver")) {
        return "delivered";
    }
    if (normalized.includes("transit") || normalized.includes("depart") || normalized.includes("arriv") || normalized.includes("hub") || normalized.includes("picked")) {
        return "in_transit";
    }
    return "pickup_scheduled";
};

const extractTrackingStatus = (payload: any): { rawStatus: string; location: string; description: string } => {
    const record = Array.isArray(payload) ? payload[0] : payload;
    const scans = Array.isArray(record?.MobileShipmentTrackings)
        ? record.MobileShipmentTrackings
        : Array.isArray(record?.scans)
            ? record.scans
            : Array.isArray(record?.history)
                ? record.history
                : [];
    const latestScan = scans.length > 0 ? scans[scans.length - 1] : null;
    const rawStatus = String(
        latestScan?.Status ||
        latestScan?.status ||
        record?.Status ||
        record?.status ||
        record?.ShipmentStatus ||
        "pickup_scheduled"
    );
    const location = String(latestScan?.Location || latestScan?.location || record?.Location || "");
    const description = String(
        latestScan?.StatusDescription ||
        latestScan?.description ||
        record?.StatusDescription ||
        `GIGL status: ${rawStatus}`
    );
    return { rawStatus, location, description };
};

const applyDeliveryStatusSync = async (
    deliveryId: string,
    waybill: string,
    rawStatus: string,
    location: string,
    description: string,
    updatedBy: "gigl_sync" | "gigl_webhook"
) => {
    const deliveryRef = db.collection("deliveries").doc(deliveryId);
    const deliverySnap = await deliveryRef.get();
    if (!deliverySnap.exists) {
        throw new functions.https.HttpsError("not-found", "Delivery record not found.");
    }

    const deliveryData = deliverySnap.data()!;
    const mappedStatus = mapGiglStatusToDeliveryStatus(rawStatus);
    const updatePayload: Record<string, any> = {
        delivery_status: mappedStatus,
        gigl_last_status: rawStatus,
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
    };
    if (mappedStatus === "delivered" && !deliveryData.actual_delivery_date) {
        updatePayload.actual_delivery_date = admin.firestore.FieldValue.serverTimestamp();
    }

    await deliveryRef.update(updatePayload);

    await db.collection("delivery_status_history").add({
        delivery_id: deliveryId,
        status: mappedStatus,
        raw_status: rawStatus,
        location: location || null,
        notes: description,
        waybill,
        updated_by: updatedBy,
        created_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    if (deliveryData.order_id && (mappedStatus === "delivered" || mappedStatus === "in_transit" || mappedStatus === "out_for_delivery")) {
        const orderStatus = mappedStatus === "delivered" ? "delivered" : "shipped";
        await db.collection("orders").doc(deliveryData.order_id).update({
            status: orderStatus,
            updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
    }

    return { deliveryId, waybill, mappedStatus, rawStatus, location, description };
};

/** Price a shipment using the documented GIGL Price V3 endpoint. */
export const getGiglPrice = functions.https.onCall(giglOptions, async (request) => {
    requireAuth(request);
    const data = request.data || {};
    if (!data.sender || !data.receiver || !Array.isArray(data.items) || data.items.length === 0) {
        throw new functions.https.HttpsError("invalid-argument", "sender, receiver and at least one item are required.");
    }

    try {
        const senderGeo = lookupStateGeo(data.sender);
        const receiverGeo = lookupStateGeo(data.receiver);
        const response = await withGiglToken((api, token) =>
            api.post("/price/v3", {
                SenderAddress: typeof data.senderAddress === "string" ? data.senderAddress : formatAddressString(data.sender),
                ReceiverAddress: typeof data.receiverAddress === "string" ? data.receiverAddress : formatAddressString(data.receiver),
                SenderStationId: data.senderStationId ?? senderGeo.stationId,
                ReceiverStationId: data.receiverStationId ?? receiverGeo.stationId,
                IsPriorityShipment: data.deliveryType === "express" || data.deliveryType === "same_day",
                VehicleType: data.vehicleType ?? 1,
                SenderLocation: normalizeGeoLocation(data.sender, data.senderLocation),
                ReceiverLocation: normalizeGeoLocation(data.receiver, data.receiverLocation),
                PickUpOptions: data.pickUpOptions ?? 0,
                ShipmentItems: normalizeShipmentItems(data.items),
            }, { headers: { "access-token": token } })
        );

        const payload = response.data?.data || response.data;
        const rawAmount =
            payload?.GrandTotal ??
            payload?.DeliveryPrice ??
            payload?.price ??
            payload?.Price ??
            payload?.amount ??
            payload?.Amount ??
            payload?.total;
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
        const response = await withGiglToken((api, token) =>
            api.get("/track/mobileShipment", {
                params: { Waybill: waybill },
                headers: { "access-token": token },
            })
        );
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
        const response = await withGiglToken((api, token) =>
            api.post("/create/dropOff", {
                TempCode: data.tempCode,
                SenderDetails: data.senderDetails,
                ReceiverDetails: data.receiverDetails,
                ShipmentDetails: data.shipmentDetails,
                ShipmentItems: data.items,
            }, { headers: { "access-token": token } })
        );
        return { success: true, data: response.data?.data || response.data };
    } catch (error) {
        console.error("GIGL create drop-off error", messageFor(error));
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError("internal", messageFor(error));
    }
});

/** Poll GIGL tracking for a waybill and sync status to Firestore deliveries & orders. */
export const syncGiglDeliveryStatus = functions.https.onCall(giglOptions, async (request) => {
    requireAuth(request);
    const deliveryId = String(request.data?.deliveryId || "").trim();
    const waybill = String(request.data?.waybill || "").trim();
    if (!deliveryId || !waybill) {
        throw new functions.https.HttpsError("invalid-argument", "deliveryId and waybill are required.");
    }

    try {
        const response = await withGiglToken((api, token) =>
            api.get("/track/mobileShipment", {
                params: { Waybill: waybill },
                headers: { "access-token": token },
            })
        );
        const payload = response.data?.data || response.data;
        const { rawStatus, location, description } = extractTrackingStatus(payload);
        const synced = await applyDeliveryStatusSync(deliveryId, waybill, rawStatus, location, description, "gigl_sync");
        return { success: true, data: { ...synced, raw: payload } };
    } catch (error) {
        console.error("GIGL status sync error", messageFor(error));
        if (error instanceof functions.https.HttpsError) throw error;
        throw new functions.https.HttpsError("internal", messageFor(error));
    }
});

/** Webhook endpoint for GIGL push status updates (optional GIGL_WEBHOOK_SECRET verification). */
export const giglWebhook = functions.https.onRequest(async (req, res) => {
    if (req.method !== "POST") {
        res.status(405).send("Method Not Allowed");
        return;
    }

    const expectedSecret = process.env.GIGL_WEBHOOK_SECRET;
    if (expectedSecret) {
        const provided = String(req.headers["x-gigl-secret"] || req.headers["x-webhook-secret"] || "");
        if (provided !== expectedSecret) {
            res.status(401).json({ success: false, error: "Invalid webhook secret" });
            return;
        }
    }

    try {
        const body = req.body || {};
        const waybill = String(body.waybill || body.Waybill || body.wayBill || body.tracking_number || "").trim();
        const rawStatus = String(body.status || body.Status || body.event || "").trim();
        const location = String(body.location || body.Location || "").trim();
        const description = String(body.description || body.StatusDescription || `GIGL webhook: ${rawStatus}`).trim();

        if (!waybill || !rawStatus) {
            res.status(400).json({ success: false, error: "waybill and status are required" });
            return;
        }

        const deliveriesSnap = await db.collection("deliveries")
            .where("gigl_waybill", "==", waybill)
            .limit(1)
            .get();

        if (deliveriesSnap.empty) {
            res.status(200).json({ success: true, ignored: true, reason: "No matching delivery for waybill" });
            return;
        }

        const synced = await applyDeliveryStatusSync(
            deliveriesSnap.docs[0].id,
            waybill,
            rawStatus,
            location,
            description,
            "gigl_webhook"
        );
        res.status(200).json({ success: true, data: synced });
    } catch (error) {
        console.error("GIGL webhook error", messageFor(error));
        res.status(500).json({ success: false, error: messageFor(error) });
    }
});
