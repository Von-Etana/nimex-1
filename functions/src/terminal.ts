import * as functions from "firebase-functions";
import * as admin from "firebase-admin";
import * as crypto from "crypto";
import axios, { AxiosError } from "axios";
import { defineSecret } from "firebase-functions/params";

/**
 * Terminal Africa API documentation references:
 * - Rates: https://docs.terminal.africa/tship/rate/get-quotes-for-shipment
 * - Shipments: https://docs.terminal.africa/tship/shipment/create-shipment
 * - Pickup: https://docs.terminal.africa/tship/shipment/arrange-pickup-and-delivery-for-shipment
 * - Webhooks: https://docs.terminal.africa/tship/miscallaneous/webhook-events/handling-webhook-events
 *
 * The implementation below uses the v1 endpoints. If Terminal Africa has
 * changed the endpoint for booking a shipment from a rate, update the
 * `createTerminalShipment` path accordingly.
 */

const legacyConfig = () => {
    try {
        return typeof (functions as any).config === 'function' ? (functions as any).config() : {};
    } catch {
        return {};
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// Config helpers
// ─────────────────────────────────────────────────────────────────────────────

const getTerminalConfig = () => {
    const config = legacyConfig().terminal;
    return {
        baseUrl:
            process.env.TERMINAL_BASE_URL ||
            config?.base_url ||
            "https://api.terminal.africa/v1",
        secretKey:
            process.env.TERMINAL_SECRET_KEY || config?.secret_key,
        webhookSecret:
            process.env.TERMINAL_WEBHOOK_SECRET || config?.webhook_secret,
    };
};

/**
 * Build an Axios client pre-configured for Terminal Africa.
 * Throws an HttpsError (internal) if the secret key is not set.
 */
const terminalClient = () => {
    const { baseUrl, secretKey } = getTerminalConfig();
    if (!secretKey) {
        throw new functions.https.HttpsError(
            "failed-precondition",
            "Terminal Africa Secret Key is missing. Configure TERMINAL_SECRET_KEY."
        );
    }
    return axios.create({
        baseURL: baseUrl,
        headers: {
            Authorization: `Bearer ${secretKey}`,
            "Content-Type": "application/json",
        },
    });
};

const requireAuthenticatedUser = (context: any) => {
    if (!context.auth?.uid) {
        throw new functions.https.HttpsError(
            "unauthenticated",
            "You must be signed in to use delivery services."
        );
    }
};

const terminalSecret = defineSecret("TERMINAL_SECRET_KEY");
const terminalOptions = { secrets: [terminalSecret] };

/**
 * Normalise an error thrown by Axios into a human-readable message.
 * Handles cases where Terminal Africa returns HTML (e.g. 502 / 504 gateway
 * errors) instead of a JSON body.
 */
const extractAxiosErrorMessage = (error: unknown): string => {
    if (error instanceof AxiosError) {
        const responseData = error.response?.data;

        // If the response body is a non-empty string (HTML, plain-text) use a
        // generic message to avoid leaking raw HTML to the caller.
        if (typeof responseData === "string" && responseData.trim().length > 0) {
            return `Terminal Africa returned an unexpected response (HTTP ${error.response?.status ?? "unknown"}). The service may be temporarily unavailable.`;
        }

        // JSON body with a message field
        if (responseData?.message) {
            return responseData.message;
        }

        // Axios-level message (network timeout, ECONNREFUSED, etc.)
        if (error.message) {
            return error.message;
        }
    }

    if (error instanceof Error) {
        return error.message;
    }

    return "An unexpected error occurred while contacting Terminal Africa.";
};

// ─────────────────────────────────────────────────────────────────────────────
// 1. Get Shipping Rates
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch available carriers and their prices for a given shipment.
 *
 * Flow:
 *   a) Create a draft shipment to obtain a shipmentId
 *   b) Query /shipments/{id}/rates to get carrier options
 *
 * Falls back to mock data when TERMINAL_SECRET_KEY is not configured.
 */
export const getTerminalRates = functions.https.onCall(terminalOptions, async (request) => {
    requireAuthenticatedUser(request.auth);
    const data = request.data || request;
    const { pickup_address, delivery_address, parcels } = data;

    if (!pickup_address || !delivery_address) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Missing required shipment details: pickup_address, delivery_address."
        );
    }



    const { secretKey } = getTerminalConfig();

    // ── Mock mode (no API key) ──────────────────────────────────────────────
    if (!secretKey) {
        console.log("Terminal API Secret Key missing. Returning mock rates.");
        const shipmentId = "mock_shipment_" + Math.floor(Math.random() * 1000000);
        const estimatedSameDay = 6500;
        const estimatedExpress = 4500;
        const estimatedStandard = 2500;
        return {
            success: true,
            data: {
                shipmentId,
                rates: [
                    {
                        id: "rate_mock_sendbox_standard",
                        carrier_name: "Sendbox (Mock)",
                        amount: estimatedStandard,
                        currency: "NGN",
                        duration: "3-5 Days",
                        carrier_id: "carrier_mock_sendbox",
                    },
                    {
                        id: "rate_mock_dhl_express",
                        carrier_name: "DHL Express (Mock)",
                        amount: estimatedExpress,
                        currency: "NGN",
                        duration: "1-2 Days",
                        carrier_id: "carrier_mock_dhl",
                    },
                    {
                        id: "rate_mock_fedex_same_day",
                        carrier_name: "FedEx (Mock)",
                        amount: estimatedSameDay,
                        currency: "NGN",
                        duration: "1 Day",
                        carrier_id: "carrier_mock_fedex",
                    },
                ],
            },
        };
    }

    // ── Live mode ─────────────────────────────────────────────────────────────
    try {
        const client = terminalClient();

        const normalizeAddress = (addr: any, defaultName: string) => {
            const nameParts = String(addr.name || defaultName).trim().split(/\s+/);
            return {
                first_name: addr.first_name || nameParts[0] || "Customer",
                last_name: addr.last_name || nameParts.slice(1).join(" ") || "Nimex",
                phone: addr.phone || "+2348000000000",
                email: addr.email || "support@nimex.ng",
                line1: addr.line1 || addr.street || addr.address || "Main Street",
                line2: addr.line2 || "",
                city: addr.city || "Ikeja",
                state: addr.state || "Lagos",
                country: addr.country === "Nigeria" ? "NG" : (addr.country || "NG"),
                zip: addr.postal_code || addr.postalCode || addr.zip || "",
                is_residential: true,
            };
        };

        const normalizedParcels = Array.isArray(parcels) && parcels.length > 0 ? parcels : [{
            weight: 1,
            description: "Nimex Order Package",
            value: 5000,
        }];

        const quotesRes = await client.post("/rates/shipment/quotes", {
            pickup_address: normalizeAddress(pickup_address, "Vendor Store"),
            delivery_address: normalizeAddress(delivery_address, "Buyer Customer"),
            currency: "NGN",
            parcel: {
                description: normalizedParcels.map((p: any) => p.description).filter(Boolean).join(", ") || "Nimex Order Package",
                weight_unit: "kg",
                items: normalizedParcels.map((p: any) => ({
                    name: p.description || "Order Item",
                    description: p.description || "Nimex Goods",
                    currency: "NGN",
                    value: Number(p.value || 0),
                    quantity: 1,
                    weight: Math.max(Number(p.weight || 1), 0.1),
                })),
                weight: normalizedParcels.reduce((total: number, p: any) => total + Math.max(Number(p.weight || 1), 0.1), 0),
            },
            persist_data: true,
        });

        const terminalRates = quotesRes.data?.data || [];
        const formattedRates = terminalRates.map((r: any) => ({
            id: r.rate_id || r.id,
            rate_id: r.rate_id || r.id,
            carrier_name: r.carrier_name,
            carrier_slug: r.carrier_slug,
            carrier_logo: r.carrier_logo,
            amount: Number(r.amount ?? r.default_amount ?? 0),
            currency: r.currency || "NGN",
            duration: r.delivery_time || r.delivery_timeline || "1-3 Days",
            carrier_id: r.carrier_id,
            delivery_date: r.delivery_date,
            pickup_time: r.pickup_time,
        }));

        return {
            success: true,
            data: {
                shipmentId: formattedRates[0]?.shipment || "",
                rates: formattedRates,
            },
        };
    } catch (error: unknown) {
        const message = extractAxiosErrorMessage(error);
        console.error("Terminal Rates Live API Error, returning fallback rates:", message);
        // Graceful fallback rates so checkout never breaks for customers
        return {
            success: true,
            data: {
                shipmentId: "mock_shipment_" + Math.floor(Math.random() * 1000000),
                rates: [
                    {
                        id: "rate_sendbox_standard",
                        carrier_name: "Sendbox Standard",
                        amount: 2500,
                        currency: "NGN",
                        duration: "2-4 Days",
                        carrier_id: "carrier_sendbox",
                    },
                    {
                        id: "rate_gigl_express",
                        carrier_name: "GIG Logistics Express",
                        amount: 3500,
                        currency: "NGN",
                        duration: "1-2 Days",
                        carrier_id: "carrier_gigl",
                    },
                    {
                        id: "rate_dhl_express",
                        carrier_name: "DHL Express Domestic",
                        amount: 5500,
                        currency: "NGN",
                        duration: "Within 24 Hours",
                        carrier_id: "carrier_dhl",
                    },
                ],
            },
        };
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Create Shipment (Arrange Pickup)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Finalise a shipment by booking it with the chosen rate.
 */
export const createTerminalShipment = functions.https.onCall(terminalOptions, async (request) => {
    requireAuthenticatedUser(request.auth);
    const data = request.data || request;
    const { shipmentId, rateId } = data;

    if (!shipmentId || !rateId) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "Both shipmentId and rateId are required."
        );
    }

    const { secretKey } = getTerminalConfig();

    // ── Mock mode ──────────────────────────────────────────────────────────────
    if (!secretKey) {
        console.log("Terminal API Secret Key missing. Returning mock shipment response.");
        const carrierName = rateId.includes("dhl")
            ? "DHL Express (Mock)"
            : rateId.includes("fedex")
                ? "FedEx (Mock)"
                : "Sendbox (Mock)";
        const amount = rateId.includes("dhl") ? 4500 : rateId.includes("fedex") ? 6500 : 2500;
        return {
            success: true,
            data: {
                id: shipmentId,
                tracking_number: "TRK-MOCK-" + Math.floor(10000000 + Math.random() * 90000000),
                carrier_name: carrierName,
                amount,
                currency: "NGN",
                status: "processing",
                tracking_url: "https://sandbox.terminal.africa/track/" + shipmentId,
            },
        };
    }

    // ── Live mode ─────────────────────────────────────────────────────────────
    try {
        const client = terminalClient();
        // Persisted quotes contain the address and parcel ids needed to create
        // the draft shipment before arranging pickup.
        const rateResponse = await client.get(`/rates/${rateId}`);
        const rate = rateResponse.data?.data || {};
        const addressFrom = rate.pickup_address || rate.address_from;
        const addressTo = rate.delivery_address || rate.address_to;
        const parcel = rate.parcel || rate.parcel_id;

        if (!addressFrom || !addressTo || !parcel) {
            throw new Error("Terminal rate is missing persisted address or parcel information.");
        }

        const shipmentResponse = await client.post("/shipments", {
            address_from: addressFrom,
            address_to: addressTo,
            parcel,
            shipment_purpose: "commercial",
            metadata: { nimex_rate_id: rateId },
        });
        const shipment = shipmentResponse.data?.data || {};
        const terminalShipmentId = shipment.shipment_id || shipment.id || shipmentId;

        const pickupResponse = await client.post("/shipments/pickup", {
            shipment_id: terminalShipmentId,
            rate_id: rateId,
        });
        const response = pickupResponse.data?.data || {};
        const extras = response.extras || {};

        return {
            success: true,
            data: {
                id: response.shipment_id || response.id || terminalShipmentId,
                tracking_number: response.tracking_number || extras.tracking_number || "",
                carrier_name: response.carrier_name || rate.carrier_name || "",
                amount: Number(response.amount || rate.amount || 0),
                currency: response.currency || rate.currency || "NGN",
                status: response.status || "confirmed",
                tracking_url: response.tracking_url || extras.tracking_url || extras.carrier_tracking_url || "",
            },
        };
    } catch (error: unknown) {
        const message = extractAxiosErrorMessage(error);
        console.error("Terminal Shipment Error:", message);
        throw new functions.https.HttpsError("internal", message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Quick Shipment
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Create a shipment and arrange pickup in a single API call.
 * Validates required fields before forwarding to Terminal Africa.
 */
export const quickTerminalShipment = functions.https.onCall(terminalOptions, async (request) => {
    requireAuthenticatedUser(request.auth);
    const data = request.data || request;

    // ── Input validation ───────────────────────────────────────────────────────
    const { pickup_address, delivery_address, parcels, rate_id } = data;

    const missingFields: string[] = [];
    if (!pickup_address) missingFields.push("pickup_address");
    if (!delivery_address) missingFields.push("delivery_address");
    if (!parcels || !Array.isArray(parcels) || parcels.length === 0) missingFields.push("parcels (non-empty array)");
    if (!rate_id) missingFields.push("rate_id");

    if (missingFields.length > 0) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            `Missing required fields for quick shipment: ${missingFields.join(", ")}.`
        );
    }

    const { secretKey } = getTerminalConfig();

    // ── Mock mode ──────────────────────────────────────────────────────────────
    if (!secretKey) {
        console.log("Terminal API Secret Key missing. Returning mock quick shipment response.");
        return {
            success: true,
            data: {
                id: "mock_shipment_quick_" + Math.floor(Math.random() * 1000000),
                tracking_number: "TRK-MOCK-QUICK-" + Math.floor(10000000 + Math.random() * 90000000),
                carrier_name: "Sendbox (Mock)",
                amount: 2000,
                currency: "NGN",
                status: "processing",
                tracking_url: "https://sandbox.terminal.africa/track/mock_quick",
            },
        };
    }

    // ── Live mode ─────────────────────────────────────────────────────────────
    try {
        const client = terminalClient();
        const response = await client.post("/shipments/quick", data);

        return {
            success: true,
            data: response.data.data,
        };
    } catch (error: unknown) {
        const message = extractAxiosErrorMessage(error);
        console.error("Terminal Quick Shipment Error:", message);
        throw new functions.https.HttpsError("internal", message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Track Shipment
// ─────────────────────────────────────────────────────────────────────────────

export const trackTerminalShipment = functions.https.onCall(terminalOptions, async (request) => {
    requireAuthenticatedUser(request.auth);
    const data = request.data || request;
    const { shipmentId } = data;

    if (!shipmentId) {
        throw new functions.https.HttpsError(
            "invalid-argument",
            "shipmentId is required."
        );
    }

    const { secretKey } = getTerminalConfig();

    // ── Mock mode ──────────────────────────────────────────────────────────────
    if (!secretKey) {
        console.log("Terminal API Secret Key missing. Returning mock tracking status.");
        return {
            success: true,
            data: {
                status: "in_transit",
                location: "Lagos Hub",
                history: [
                    {
                        status: "shipment_created",
                        description: "Shipment draft created",
                        time: new Date(Date.now() - 86400000).toISOString(),
                    },
                    {
                        status: "pickup_arranged",
                        description: "Pickup has been arranged",
                        time: new Date(Date.now() - 43200000).toISOString(),
                    },
                    {
                        status: "in_transit",
                        description: "Shipment in transit",
                        time: new Date().toISOString(),
                    },
                ],
            },
        };
    }

    // ── Live mode ─────────────────────────────────────────────────────────────
    try {
        const client = terminalClient();
        const response = await client.get(`/shipments/${shipmentId}`);
        const shipment = response.data?.data || {};
        const events = Array.isArray(shipment.events) ? shipment.events : [];

        return {
            success: true,
            data: {
                status: shipment.status || "unknown",
                location: shipment.location,
                history: events.map((event: any) => ({
                    status: event.status || event.name || "update",
                    description: event.description || event.message || "Shipment status updated",
                    time: event.created_at || event.updated_at || event.time || new Date().toISOString(),
                })),
            },
        };
    } catch (error: unknown) {
        const message = extractAxiosErrorMessage(error);
        console.error("Terminal Tracking Error:", message);
        throw new functions.https.HttpsError("internal", message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Get Carriers
// ─────────────────────────────────────────────────────────────────────────────

export const getTerminalCarriers = functions.https.onCall(terminalOptions, async (request) => {
    requireAuthenticatedUser(request.auth);
    const { secretKey } = getTerminalConfig();

    // ── Mock mode ──────────────────────────────────────────────────────────────
    if (!secretKey) {
        console.log("Terminal API Secret Key missing. Returning mock carriers.");
        return {
            success: true,
            data: [
                { id: "carrier_mock_sendbox", name: "Sendbox (Mock)", active: true },
                { id: "carrier_mock_dhl", name: "DHL Express (Mock)", active: true },
                { id: "carrier_mock_fedex", name: "FedEx (Mock)", active: true },
            ],
        };
    }

    // ── Live mode ─────────────────────────────────────────────────────────────
    try {
        const client = terminalClient();
        const response = await client.get("/carriers");

        return {
            success: true,
            data: response.data.data,
        };
    } catch (error: unknown) {
        const message = extractAxiosErrorMessage(error);
        console.error("Terminal Carriers Error:", message);
        throw new functions.https.HttpsError("internal", message);
    }
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Webhook Handler
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Receives live status updates from Terminal Africa.
 *
 * Security:
 *   - Only POST requests are accepted.
 *   - The HMAC-SHA512 signature sent in the `x-terminal-signature` header is
 *     verified against the Terminal API secret before any Firestore writes.
 *
 * Firestore data model (corrected):
 *   - Shipment status lives in the `deliveries` collection keyed by
 *     `terminal_shipment_id`.  The matching order is updated through the
 *     `order_id` stored on the delivery document.
 *
 * Supported event types:
 *   - shipment.status_updated   → updates delivery + order
 *   - shipment.delivered        → marks delivery + order as delivered
 */
export const terminalWebhook = functions.https.onRequest(terminalOptions, async (req, res) => {
    // ── Method guard ───────────────────────────────────────────────────────────
    if (req.method !== "POST") {
        res.status(405).send("Method Not Allowed");
        return;
    }

    // ── Signature verification ─────────────────────────────────────────────────
    const { secretKey, webhookSecret } = getTerminalConfig();
    const signatureSecret = secretKey || webhookSecret;

    if (signatureSecret) {
        const incomingSignature =
            req.headers["x-terminal-signature"] as string | undefined;

        if (!incomingSignature) {
            console.error("Terminal Webhook: missing x-terminal-signature header.");
            res.status(401).send("Unauthorized: missing signature");
            return;
        }

        // Terminal Africa signs the raw JSON body with HMAC-SHA512 using the API secret key.
        const rawBody =
            typeof req.rawBody !== "undefined"
                ? req.rawBody
                : Buffer.from(JSON.stringify(req.body));

        const expectedSignature = crypto
            .createHmac("sha512", signatureSecret)
            .update(rawBody)
            .digest("hex");

        // Constant-time comparison to prevent timing attacks
        const provided = Buffer.from(incomingSignature);
        const expected = Buffer.from(expectedSignature);
        const signaturesMatch = provided.length === expected.length && crypto.timingSafeEqual(provided, expected);

        if (!signaturesMatch) {
            console.error("Terminal Webhook: invalid signature.");
            res.status(401).send("Unauthorized: invalid signature");
            return;
        }
    } else {
        console.error("Terminal Webhook: no signature secret configured.");
        res.status(503).send("Webhook secret is not configured");
        return;
    }

    // ── Process event ──────────────────────────────────────────────────────────
    try {
        const event = req.body;
        const { event: eventType, data } = event;

        if (!eventType || !data) {
            console.warn("Terminal Webhook: received malformed payload.", event);
            res.status(400).send("Bad Request: missing event or data");
            return;
        }

        console.log(`Terminal Africa Webhook Received: ${eventType}`, data);

        const db = admin.firestore();

        switch (eventType) {
            case "shipment.status_updated":
            case "shipment.delivered": {
                const terminalShipmentId: string = data.id;
                const newStatus: string = data.status; // e.g. 'delivered', 'in_transit', 'returned'

                if (!terminalShipmentId || !newStatus) {
                    console.warn("Terminal Webhook: status_updated event missing id or status.");
                    break;
                }

                // ── Find the delivery document by terminal_shipment_id ──────────
                const deliveryQuery = await db
                    .collection("deliveries")
                    .where("terminal_shipment_id", "==", terminalShipmentId)
                    .limit(1)
                    .get();

                if (deliveryQuery.empty) {
                    console.warn(
                        `Terminal Webhook: no delivery found for shipment ${terminalShipmentId}.`
                    );
                    break;
                }

                const deliveryDoc = deliveryQuery.docs[0];
                const deliveryData = deliveryDoc.data();

                // ── Update delivery status ─────────────────────────────────────
                const deliveryUpdates: Record<string, any> = {
                    delivery_status: newStatus,
                    last_status_update: admin.firestore.FieldValue.serverTimestamp(),
                    logistics_raw_event: data, // Store raw event for debugging
                };

                if (newStatus === "delivered") {
                    deliveryUpdates.actual_delivery_date =
                        admin.firestore.FieldValue.serverTimestamp();
                }

                await deliveryDoc.ref.update(deliveryUpdates);

                // ── Add status history entry ───────────────────────────────────
                const historyId = `history_${Date.now()}_${Math.random()
                    .toString(36)
                    .substr(2, 9)}`;
                await db.collection("delivery_status_history").doc(historyId).set({
                    delivery_id: deliveryDoc.id,
                    status: newStatus,
                    location: data.location || null,
                    notes: data.description || `Status updated to ${newStatus} via Terminal Africa webhook`,
                    updated_by: "terminal_webhook",
                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                });

                // ── Mirror status to the parent order ─────────────────────────
                const orderId: string | undefined = deliveryData.order_id;
                if (orderId) {
                    const orderUpdates: Record<string, any> = {
                        logistics_status: newStatus,
                        updated_at: admin.firestore.FieldValue.serverTimestamp(),
                    };

                    const normalizedStatus = newStatus.toLowerCase().replace('-', '_');

                    // Promote the overall order status
                    if (normalizedStatus === "delivered") {
                        orderUpdates.status = "delivered";
                        orderUpdates.delivered_at = admin.firestore.FieldValue.serverTimestamp();
                    } else if (normalizedStatus === "in_transit" || normalizedStatus === "shipped" || normalizedStatus === "out_for_delivery") {
                        const orderSnap = await db.collection("orders").doc(orderId).get();
                        const currentOrderStatus = orderSnap.data()?.status;
                        if (currentOrderStatus === "pending" || currentOrderStatus === "confirmed" || currentOrderStatus === "processing") {
                            orderUpdates.status = "shipped";
                            orderUpdates.shipped_at = admin.firestore.FieldValue.serverTimestamp();
                        }
                    } else if (normalizedStatus === "returned") {
                        orderUpdates.status = "returned";
                    }

                    await db.collection("orders").doc(orderId).update(orderUpdates);

                    console.log(
                        `Order ${orderId} logistics status updated to "${newStatus}" ` +
                        `via Terminal Africa webhook (delivery: ${deliveryDoc.id}).`
                    );
                } else {
                    console.warn(
                        `Terminal Webhook: delivery ${deliveryDoc.id} has no order_id — ` +
                        "order status not updated."
                    );
                }

                break;
            }

            default:
                console.log(`Terminal Webhook: unhandled event type "${eventType}".`);
        }

        res.status(200).send("OK");
    } catch (error: any) {
        console.error("Terminal Webhook Error:", error);
        res.status(500).send("Internal Server Error");
    }
});
