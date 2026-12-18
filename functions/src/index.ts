import * as functions from "firebase-functions";
import { setGlobalOptions } from "firebase-functions/v2";
import * as admin from "firebase-admin";
import axios from "axios";
import cors from "cors";
import * as crypto from "crypto";
import * as dotenv from "dotenv";
import { createInAppNotification, sendPushNotification, notifyAdmins } from "./notifications";

// Load environment variables
dotenv.config();

// Set global options to prevent GCP CPU quota issues on trial accounts
setGlobalOptions({
    maxInstances: 1,
    memory: "256MiB",
    cpu: "gcf_gen1",
    concurrency: 1
});

// Initialize Firebase Admin safely
const app = admin.apps.length ? admin.app() : admin.initializeApp();
const db = app.firestore();
const legacyConfig = () => {
    try {
        return typeof (functions as any).config === 'function' ? (functions as any).config() : {};
    } catch {
        return {};
    }
};

// CORS Handler - Restrict to known origins
const allowedOrigins = [
    "https://nimex.ng",
    "https://www.nimex.ng",
    "https://nimex-ecommerce.web.app",
    ...(process.env.NODE_ENV !== "production" ? ["http://localhost:5173", "http://localhost:3000"] : []),
];
const corsHandler = cors({ origin: allowedOrigins });

// Configuration
const getPaystackClient = () => {
    const key = process.env.PAYSTACK_SECRET_KEY || legacyConfig().paystack?.secret_key;
    if (!key) {
        console.error("CRITICAL: PAYSTACK_SECRET_KEY is not configured. Payment functions will fail.");
    }
    return axios.create({
        baseURL: "https://api.paystack.co",
        headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
        },
    });
};

// Helper: Verify Firebase Auth Token from Authorization header
async function verifyAuthToken(req: functions.https.Request): Promise<admin.auth.DecodedIdToken> {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
        throw { status: 401, message: "Missing or invalid Authorization header" };
    }
    const idToken = authHeader.split("Bearer ")[1];
    try {
        return await admin.auth().verifyIdToken(idToken);
    } catch {
        throw { status: 401, message: "Invalid or expired auth token" };
    }
}

// Helper: Wrap CORS and Error Handling
const wrapCors = (req: functions.https.Request, res: any, handler: () => Promise<any>) => {
    return corsHandler(req, res, async () => {
        try {
            await handler();
        } catch (error: any) {
            console.error("Function Error:", error);
            const status = error.status || (error.response ? error.response.status : 500);
            const message = error.message || (error.response ? error.response.data.message : "Internal error");
            res.status(status).json({ success: false, error: message });
        }
    });
};

/**
 * Verify Paystack Webhook Signature
 */
const verifyPaystackSignature = (payload: string, signature: string): boolean => {
    const key = process.env.PAYSTACK_SECRET_KEY || legacyConfig().paystack?.secret_key;
    const hash = crypto
        .createHmac("sha512", key || "")
        .update(payload)
        .digest("hex");
    return hash === signature;
};

/**
 * Paystack Webhook Handler
 * Handles various Paystack events including:
 * - charge.success: Successful payment
 * - transfer.success: Successful transfer/payout
 * - subscription.create: New subscription
 * - charge.abandoned: User abandoned payment (DO NOT mark as failed)
 */
export const paystackWebhook = functions.https.onRequest(async (req, res) => {
    try {
        // Only accept POST requests
        if (req.method !== "POST") {
            res.status(405).send("Method Not Allowed");
            return;
        }

        // Verify webhook signature
        const signature = req.headers["x-paystack-signature"] as string;
        const payload = JSON.stringify(req.body);

        if (!signature || !verifyPaystackSignature(payload, signature)) {
            console.warn("Invalid Paystack webhook signature");
            res.status(401).send("Invalid signature");
            return;
        }

        const event = req.body;
        const eventType = event.event;
        const data = event.data;

        console.log(`Received Paystack webhook: ${eventType}`, { reference: data.reference });

        switch (eventType) {
            case "charge.success":
                await handleChargeSuccess(data);
                break;

            case "charge.abandoned":
                // IMPORTANT: Do NOT mark as failed - user just didn't complete payment
                // This is expected behavior when user closes payment modal
                console.log(`Payment abandoned: ${data.reference} - No action taken (this is normal)`);
                // Optionally log for analytics but don't update any status
                await logPaymentEvent(data.reference, "abandoned", data);
                break;

            case "transfer.success":
                await handleTransferSuccess(data);
                break;

            case "transfer.failed":
                await handleTransferFailed(data);
                break;

            case "subscription.create":
                await handleSubscriptionCreate(data);
                break;

            case "subscription.not_renew":
                await handleSubscriptionNotRenew(data);
                break;

            default:
                console.log(`Unhandled Paystack event: ${eventType}`);
        }

        // Always return 200 to Paystack to acknowledge receipt
        res.status(200).json({ received: true });

    } catch (error: any) {
        console.error("Paystack webhook error:", error);
        // Still return 200 to prevent Paystack from retrying
        res.status(200).json({ received: true, error: error.message });
    }
});

/**
 * Verify Flutterwave Webhook Signature
 */
const verifyFlutterwaveSignature = (signature: string | undefined): boolean => {
    const secretHash = process.env.FLUTTERWAVE_WEBHOOK_HASH || legacyConfig().flutterwave?.webhook_hash;
    if (!secretHash) {
        console.warn("FLUTTERWAVE_WEBHOOK_HASH is not configured.");
        // Dev fallback to prevent signature failure during local testing
        if (process.env.NODE_ENV !== "production") {
            return true;
        }
        return false;
    }
    return signature === secretHash;
};

/**
 * Flutterwave Webhook Handler
 */
export const flutterwaveWebhook = functions.https.onRequest(async (req, res) => {
    try {
        if (req.method !== "POST") {
            res.status(405).send("Method Not Allowed");
            return;
        }

        const signature = req.headers["verif-hash"] as string;
        if (!signature || !verifyFlutterwaveSignature(signature)) {
            console.warn("Invalid Flutterwave webhook signature");
            res.status(401).send("Invalid signature");
            return;
        }

        const payload = req.body;
        const event = payload.event;
        const data = payload.data;

        console.log(`Received Flutterwave webhook: ${event}`, { id: data?.id, reference: data?.reference, tx_ref: data?.tx_ref });

        // Event names: "transfer.completed", "transfer.failed", "charge.completed"
        if (event === "transfer.completed") {
            await handleTransferSuccess({ reference: data.reference });
        } else if (event === "transfer.failed") {
            await handleTransferFailed({ reference: data.reference, reason: data.complete_message || "Transfer failed" });
        } else if (event === "charge.completed") {
            await handleFlutterwaveChargeSuccess(data);
        } else {
            console.log(`Unhandled Flutterwave event: ${event}`);
        }

        res.status(200).json({ received: true });
    } catch (error: any) {
        console.error("Flutterwave webhook error:", error);
        res.status(200).json({ received: true, error: error.message });
    }
});

/**
 * Handle successful Flutterwave charge (payment)
 */
async function handleFlutterwaveChargeSuccess(data: any) {
    if (data.status !== "successful") {
        console.log(`Flutterwave charge status is '${data.status}', not successful. Skipping.`);
        return;
    }

    const reference = data.tx_ref || data.reference;
    if (!reference) {
        console.warn("No tx_ref or reference in Flutterwave webhook data");
        return;
    }

    const amount = Number(data.amount); // Flutterwave amounts are already in Naira
    const metadata = data.meta || data.metadata || {};

    console.log(`Processing successful Flutterwave charge: ${reference}, amount: ${amount}`);

    // Check if this is a subscription payment
    if (reference.includes("NIMEX-SUB-") || metadata.type === "subscription") {
        await handleSubscriptionPayment(reference, amount, {
            ...data,
            metadata: { ...metadata, payment_gateway: "flutterwave" },
            customer: data.customer
        });
    }
    // Check if this is an order payment
    else if (reference.includes("NIMEX-") || metadata.order_id) {
        await handleOrderPayment(reference, amount, {
            ...data,
            metadata: { ...metadata, payment_gateway: "flutterwave" },
            customer: data.customer
        });
    }

    // Log the successful payment idempotently
    await logPaymentEvent(reference, "success", {
        ...data,
        gateway: "flutterwave"
    });
}

/**
 * Handle successful charge (payment)
 */
async function handleChargeSuccess(data: any) {
    const reference = data.reference;
    const amount = data.amount / 100; // Convert from kobo to naira
    const metadata = data.metadata || {};

    console.log(`Processing successful charge: ${reference}, amount: ${amount}`);

    // Check if this is a subscription payment
    if (reference.includes("NIMEX-SUB-") || metadata.type === "subscription") {
        await handleSubscriptionPayment(reference, amount, data);
    }
    // Check if this is an order payment
    else if (reference.includes("NIMEX-") || metadata.order_id) {
        await handleOrderPayment(reference, amount, data);
    }

    // Log the successful payment
    await logPaymentEvent(reference, "success", data);
}

/**
 * Handle subscription payment
 */
async function handleSubscriptionPayment(reference: string, amount: number, data: any) {
    try {
        // Idempotency check: skip if already recorded
        const existingTx = await db.collection("payment_transactions")
            .where("payment_reference", "==", reference)
            .where("type", "==", "subscription")
            .limit(1)
            .get();
        if (!existingTx.empty) {
            console.log(`Subscription payment already processed for reference: ${reference}, skipping.`);
            return;
        }
        const metadata = data.metadata || {};
        
        // Extract vendor ID and plan from metadata (fallback to reference for legacy compatibility)
        let vendorId = metadata.vendor_id;
        let plan = metadata.plan;
        
        if (!vendorId || !plan) {
            const parts = reference.split("-");
            if (parts.length >= 4 && parts[1] === "SUB") {
                vendorId = parts[2];
                plan = parts[3];
            } else {
                console.error("Could not parse subscription details from metadata or reference");
                return;
            }
        }

        // Server-side price validation
        const planPrices: Record<string, number> = {
            monthly: 1550,
            quarterly: 3550,
            semi_annual: 6550,
            annual: 10550,
        };

        const expectedPrice = planPrices[plan];
        if (!expectedPrice) {
            console.error(`Invalid subscription plan: ${plan}`);
            return;
        }

        if (amount < expectedPrice) {
            console.error(`Insufficient payment for ${plan} plan. Paid: ${amount}, Expected: ${expectedPrice}`);
            return;
        }

            // Get plan duration
            const planDurations: Record<string, number> = {
                monthly: 1,
                quarterly: 3,
                semi_annual: 6,
                annual: 12,
            };

            const durationMonths = planDurations[plan] || 1;
            const startDate = new Date();
            const endDate = new Date();
            endDate.setMonth(endDate.getMonth() + durationMonths);

            // Update vendor subscription status
            await db.collection("vendors").doc(vendorId).update({
                subscription_plan: plan,
                subscription_status: "active",
                subscription_start_date: startDate.toISOString(),
                subscription_end_date: endDate.toISOString(),
                updated_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            // Log transaction for admin dashboard
            const paymentMethod = metadata.payment_gateway || "paystack";
            await db.collection("payment_transactions").add({
                amount: amount,
                payment_status: "paid",
                payment_method: paymentMethod,
                payment_reference: reference,
                created_at: admin.firestore.FieldValue.serverTimestamp(),
                vendor_id: vendorId,
                buyer_id: vendorId,
                type: "subscription",
                description: `Subscription Payment - ${plan} Plan`,
                customer_email: data.customer?.email || "",
            });

            console.log(`Subscription activated for vendor ${vendorId}: ${plan} plan until ${endDate.toISOString()}`);
    } catch (error) {
        console.error("Error handling subscription payment:", error);
        throw error;
    }
}

/**
 * Handle order payment
 */
async function handleOrderPayment(reference: string, amount: number, data: any) {
    try {
        // Idempotency check: skip if this reference was already processed
        const existingTx = await db.collection("payment_transactions")
            .where("payment_reference", "==", reference)
            .where("type", "==", "order")
            .limit(1)
            .get();
        if (!existingTx.empty) {
            console.log(`Order payment already processed for reference: ${reference}, skipping.`);
            return;
        }

        const metadata = data.metadata || {};
        const paymentMethod = metadata.payment_gateway || "paystack";
        const rawOrderIds: string[] = [];
        if (Array.isArray(metadata.order_ids)) {
            for (const id of metadata.order_ids) {
                if (typeof id === "string" && id.trim()) rawOrderIds.push(id.trim());
            }
        } else if (typeof metadata.order_ids === "string" && metadata.order_ids.trim()) {
            for (const id of metadata.order_ids.split(",")) {
                if (id.trim()) rawOrderIds.push(id.trim());
            }
        }
        if (typeof metadata.order_id === "string" && metadata.order_id.trim()) {
            rawOrderIds.push(metadata.order_id.trim());
        }
        const orderIds = Array.from(new Set(rawOrderIds));

        for (const orderId of orderIds) {
            // Update order payment status
            const orderRef = db.collection("orders").doc(orderId);
            const orderDoc = await orderRef.get();

            if (orderDoc.exists) {
                const orderData = orderDoc.data();
                const orderAmount = orderIds.length > 1 && Number(orderData?.total_amount) > 0
                    ? Number(orderData?.total_amount)
                    : amount;

                await orderRef.update({
                    payment_status: "paid",
                    status: orderData?.status === "pending" ? "confirmed" : (orderData?.status || "confirmed"),
                    payment_reference: reference,
                    payment_method: paymentMethod,
                    payment_date: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                });

                // Create escrow transaction if needed
                if (orderData && !orderData.escrow_id) {
                    const escrowRef = await db.collection("escrow_transactions").add({
                        order_id: orderId,
                        buyer_id: orderData.buyer_id || orderData.user_id,
                        vendor_id: orderData.vendor_id,
                        total_amount: orderAmount,
                        amount: orderAmount,
                        platform_fee: Math.round(orderAmount * 0.05 * 100) / 100, // 5% platform fee
                        vendor_amount: Math.round(orderAmount * 0.95 * 100) / 100, // 95% to vendor
                        status: "held",
                        held_at: admin.firestore.FieldValue.serverTimestamp(),
                        created_at: admin.firestore.FieldValue.serverTimestamp(),
                    });

                    await orderRef.update({
                        escrow_id: escrowRef.id,
                        escrow_status: "held",
                    });

                    // Send SMS to Vendor
                    try {
                        const vendorDoc = await db.collection("vendors").doc(orderData.vendor_id).get();
                        const vendorData = vendorDoc.data();
                        const vendorPhone = vendorData?.business_phone || vendorData?.phone;

                        if (vendorPhone) {
                            const message = `New Order! You have received a new order #${orderId} for N${orderAmount.toLocaleString()}. Check your dashboard to process it.`;
                            await sendSmsViaTermii(vendorPhone, message);
                        }
                    } catch (smsError) {
                        console.error("Failed to send order SMS to vendor:", smsError);
                    }
                }

                // Decrement product stock after payment is confirmed.
                // This happens server-side so the client checkout does not need
                // elevated product write permissions.
                try {
                    const itemsSnap = await db.collection("order_items")
                        .where("order_id", "==", orderId)
                        .get();

                    if (!itemsSnap.empty) {
                        await db.runTransaction(async (transaction) => {
                            for (const itemDoc of itemsSnap.docs) {
                                const itemData = itemDoc.data();
                                const productRef = db.collection("products").doc(itemData.product_id);
                                const productDoc = await transaction.get(productRef);

                                if (!productDoc.exists) {
                                    console.warn(`Product ${itemData.product_id} not found while decrementing stock for order ${orderId}`);
                                    continue;
                                }

                                const currentStock = Number(productDoc.data()?.stock_quantity || 0);
                                const quantity = Number(itemData.quantity || 0);
                                const newStock = Math.max(0, currentStock - quantity);

                                transaction.update(productRef, {
                                    stock_quantity: newStock,
                                    stockQuantity: newStock,
                                    updated_at: admin.firestore.FieldValue.serverTimestamp(),
                                });
                            }
                        });
                    }
                } catch (stockError) {
                    console.error("Failed to decrement product stock for paid order:", stockError);
                }

                console.log(`Order ${orderId} marked as paid`);

                const buyerId = orderData?.buyer_id || orderData?.user_id || metadata.buyer_id;
                const orderNumber = orderData?.order_number || orderId;
                if (buyerId) {
                    await createInAppNotification(
                        buyerId,
                        "payment_success",
                        "Payment Confirmed ✅",
                        `Your payment of ₦${orderAmount.toLocaleString()} for Order #${orderNumber} was confirmed.`,
                        { orderId, orderNumber, amount: orderAmount }
                    );
                    await sendPushNotification(
                        buyerId,
                        "Payment Confirmed ✅",
                        `Your payment for Order #${orderNumber} was confirmed.`,
                        { orderId, type: "payment_success" }
                    );
                }
                if (orderData?.vendor_id) {
                    await createInAppNotification(
                        orderData.vendor_id,
                        "order_confirmed",
                        "Paid Order Confirmed! 💰",
                        `Order #${orderNumber} (₦${orderAmount.toLocaleString()}) is paid and ready for fulfillment.`,
                        { orderId, orderNumber, amount: orderAmount }
                    );
                    await sendPushNotification(
                        orderData.vendor_id,
                        "Paid Order Confirmed! 💰",
                        `Order #${orderNumber} is paid and ready to ship.`,
                        { orderId, type: "order_confirmed" }
                    );
                }
            }
        }

        // Log payment transaction
        await db.collection("payment_transactions").add({
            amount: amount,
            payment_status: "paid",
            payment_method: paymentMethod,
            payment_reference: reference,
            created_at: admin.firestore.FieldValue.serverTimestamp(),
            order_id: orderIds[0] || null,
            order_ids: orderIds,
            buyer_id: metadata.buyer_id || null,
            type: "order",
            description: `Order Payment - ${orderIds.join(", ") || reference}`,
            customer_email: data.customer?.email || "",
        });

    } catch (error) {
        console.error("Error handling order payment:", error);
        throw error;
    }
}

/**
 * Handle successful transfer (payout to vendor)
 */
async function handleTransferSuccess(data: any) {
    const reference = data.reference;
    console.log(`Transfer successful: ${reference}`);

    let completedPayout: any = null;
    await db.runTransaction(async (transaction) => {
        const payoutQuery = db.collection("payouts")
            .where("transfer_reference", "==", reference)
            .limit(1);
        const payoutSnap = await transaction.get(payoutQuery);

        if (payoutSnap.empty) {
            console.warn(`No payout document found for successful transfer reference: ${reference}`);
            return;
        }

        const payoutDoc = payoutSnap.docs[0];
        completedPayout = { id: payoutDoc.id, ...payoutDoc.data() };
        
        // Update payout status to completed
        transaction.update(payoutDoc.ref, {
            status: "completed",
            completed_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
        });

        // Find and update corresponding wallet transaction
        const walletTxQuery = db.collection("wallet_transactions")
            .where("reference", "==", payoutDoc.data().reference)
            .limit(1);
        const walletTxSnap = await transaction.get(walletTxQuery);

        if (!walletTxSnap.empty) {
            transaction.update(walletTxSnap.docs[0].ref, {
                status: "successful",
            });
        }
    });

    if (completedPayout?.vendor_id) {
        await createInAppNotification(
            completedPayout.vendor_id,
            "withdrawal_completed",
            "Withdrawal Completed 💰",
            `Your payout of ₦${Number(completedPayout.amount).toLocaleString()} has been sent to your bank account.`,
            { payoutId: completedPayout.id, reference, amount: completedPayout.amount }
        );
        await sendPushNotification(
            completedPayout.vendor_id,
            "Withdrawal Completed 💰",
            `₦${Number(completedPayout.amount).toLocaleString()} has been sent to your bank account.`,
            { payoutId: completedPayout.id, type: "withdrawal_completed" }
        );
    }
}

/**
 * Handle failed transfer (payout failed)
 * Performs automatic vendor wallet refund atomically.
 */
async function handleTransferFailed(data: any) {
    const reference = data.reference;
    console.error(`Transfer failed: ${reference}`, data);

    let failedPayout: any = null;
    await db.runTransaction(async (transaction) => {
        // Update payout status
        const payoutQuery = db.collection("payouts")
            .where("transfer_reference", "==", reference)
            .limit(1);
        const payoutSnap = await transaction.get(payoutQuery);

        if (payoutSnap.empty) {
            console.warn(`No payout document found for failed transfer reference: ${reference}`);
            return;
        }

        const payoutDoc = payoutSnap.docs[0];
        const payoutData = payoutDoc.data();

        if (payoutData.status === "failed") {
            console.log(`Payout ${payoutDoc.id} already marked as failed`);
            return;
        }
        failedPayout = { id: payoutDoc.id, ...payoutData };

        // Refund the vendor's wallet balance
        const vendorRef = db.collection("vendors").doc(payoutData.vendor_id);
        const vendorSnap = await transaction.get(vendorRef);
        const currentBalance = vendorSnap.data()?.wallet_balance || 0;

        transaction.update(vendorRef, {
            wallet_balance: currentBalance + payoutData.amount,
            updated_at: admin.firestore.FieldValue.serverTimestamp()
        });

        // Mark payout as failed
        transaction.update(payoutDoc.ref, {
            status: "failed",
            failure_reason: data.reason || "Transfer failed (reported via webhook)",
            failed_at: admin.firestore.FieldValue.serverTimestamp(),
            updated_at: admin.firestore.FieldValue.serverTimestamp()
        });

        // Find and update corresponding wallet transaction
        const walletTxQuery = db.collection("wallet_transactions")
            .where("reference", "==", payoutData.reference)
            .limit(1);
        const walletTxSnap = await transaction.get(walletTxQuery);

        if (!walletTxSnap.empty) {
            transaction.update(walletTxSnap.docs[0].ref, {
                status: "failed",
                balance_after: currentBalance + payoutData.amount,
                description: `Failed: ${data.reason || "Bank transfer failed"}`
            });
        }
        
        console.log(`Successfully refunded ${payoutData.amount} to vendor ${payoutData.vendor_id} due to failed transfer ${reference}`);
    });

    if (failedPayout?.vendor_id) {
        await createInAppNotification(
            failedPayout.vendor_id,
            "withdrawal_failed",
            "Withdrawal Failed — Balance Refunded",
            `Your ₦${Number(failedPayout.amount).toLocaleString()} payout failed and has been refunded to your wallet.`,
            { payoutId: failedPayout.id, reference, amount: failedPayout.amount }
        );
        await notifyAdmins(
            "withdrawal_failed",
            "Vendor Payout Transfer Failed",
            `Transfer ${reference} failed for vendor ${failedPayout.vendor_id} (₦${Number(failedPayout.amount).toLocaleString()}). Balance refunded.`,
            { payoutId: failedPayout.id, vendorId: failedPayout.vendor_id, reference }
        );
    }
}

/**
 * Handle subscription creation
 */
async function handleSubscriptionCreate(data: any) {
    console.log(`Subscription created: ${data.subscription_code}`);
    // Handle if using Paystack's subscription feature directly
}

/**
 * Handle subscription not renewed
 */
async function handleSubscriptionNotRenew(data: any) {
    console.log(`Subscription not renewed: ${data.subscription_code}`);
    // Mark vendor subscription as expired
    if (data.customer?.email) {
        const vendorQuery = await db.collection("profiles")
            .where("email", "==", data.customer.email)
            .where("role", "==", "vendor")
            .limit(1)
            .get();

        if (!vendorQuery.empty) {
            const userId = vendorQuery.docs[0].id;
            await db.collection("vendors").doc(userId).update({
                subscription_status: "expired",
                updated_at: admin.firestore.FieldValue.serverTimestamp(),
            });
        }
    }
}

/**
 * Log payment events for analytics/debugging
 */
async function logPaymentEvent(reference: string, status: string, data: any) {
    try {
        await db.collection("payment_events").add({
            reference,
            status,
            event_data: data,
            created_at: admin.firestore.FieldValue.serverTimestamp(),
        });
    } catch (error) {
        console.error("Error logging payment event:", error);
    }
}

/**
 * Initialize Payment (Paystack)
 */
export const initializePayment = functions.https.onRequest(async (req, res) => {
    wrapCors(req, res, async () => {
        // Verify caller is authenticated
        await verifyAuthToken(req);

        const { email, amount, reference, callback_url, metadata } = req.body;

        if (!email || !amount) {
            res.status(400).json({ success: false, error: "Email and amount are required" });
            return;
        }

        const response = await getPaystackClient().post("/transaction/initialize", {
            email,
            amount: amount.toString(),
            reference,
            callback_url,
            metadata,
        });

        res.json({ success: true, data: response.data.data });
    });
});

/**
 * Verify Payment (Paystack)
 */
export const verifyPayment = functions.https.onRequest(async (req, res) => {
    wrapCors(req, res, async () => {
        // Verify caller is authenticated
        await verifyAuthToken(req);

        const { reference } = req.body;

        if (!reference) {
            res.status(400).json({ success: false, error: "Reference is required" });
            return;
        }

        const response = await getPaystackClient().get(`/transaction/verify/${reference}`);
        const data = response.data.data;

        if (data.status === "success") {
            // Process order or subscription payment server-side via Admin SDK
            await handleChargeSuccess(data);
            res.json({ success: true, data });
        } else {
            res.json({ success: false, error: "Payment verification failed" });
        }
    });
});




/**
 * Release Escrow (Secure Backend Logic)
 * Moves funds from Escrow to Vendor Wallet
 */
export const releaseEscrow = functions.https.onRequest(async (req, res) => {
    wrapCors(req, res, async () => {
        // Verify caller is authenticated and is admin or relevant party
        const decodedToken = await verifyAuthToken(req);
        const callerUid = decodedToken.uid;

        const { orderId, releaseType, notes } = req.body;

        // Verify Inputs
        if (!orderId) throw new Error("Order ID is required");

        // Verify caller is admin or the buyer/vendor of this order
        const orderCheck = await db.collection("orders").doc(orderId).get();
        if (!orderCheck.exists) throw { status: 404, message: "Order not found" };
        const orderInfo = orderCheck.data()!;
        const callerProfile = await db.collection("profiles").doc(callerUid).get();
        const isAdmin = callerProfile.exists && callerProfile.data()?.role === "admin";
        const orderBuyerId = orderInfo.buyer_id || orderInfo.user_id;
        // Only the buyer or an admin may release escrow (vendors cannot self-release)
        if (!isAdmin && callerUid !== orderBuyerId) {
            throw { status: 403, message: "Only the buyer or an administrator can release escrow for this order" };
        }

        // Transactional Consistency
        await db.runTransaction(async (transaction) => {
            // 1. Get Escrow Transaction
            const escrowRef = db.collection("escrow_transactions").where("order_id", "==", orderId).limit(1);
            const escrowSnapshot = await transaction.get(escrowRef);

            if (escrowSnapshot.empty) {
                throw new Error("Escrow transaction not found");
            }
            const escrowDoc = escrowSnapshot.docs[0];
            const escrowData = escrowDoc.data();

            const allowedStatuses = isAdmin || releaseType === "dispute_resolution" ? ["held", "disputed"] : ["held"];
            if (!allowedStatuses.includes(escrowData.status)) {
                throw new Error(`Escrow status is '${escrowData.status}', cannot release.`);
            }

            // 2. Get Vendor
            const vendorRef = db.collection("vendors").doc(escrowData.vendor_id);
            const vendorDoc = await transaction.get(vendorRef);

            if (!vendorDoc.exists) {
                throw new Error("Vendor not found");
            }

            // 3. Update Escrow Status
            transaction.update(escrowDoc.ref, {
                status: "released",
                released_at: admin.firestore.FieldValue.serverTimestamp(),
                release_reason: notes || "Delivery Confirmed",
                release_type: releaseType // 'manual_buyer', 'auto', etc.
            });

            // 4. Update Vendor Balance (atomic increment to prevent race conditions)
            const creditAmount = Number(escrowData.vendor_amount);

            transaction.update(vendorRef, {
                wallet_balance: admin.firestore.FieldValue.increment(creditAmount),
                total_sales: admin.firestore.FieldValue.increment(1)
            });

            const newBalance = (vendorDoc.data()?.wallet_balance || 0) + creditAmount;

            // 5. Create Wallet Transaction Record
            const txRef = db.collection("wallet_transactions").doc();
            transaction.set(txRef, {
                vendor_id: escrowData.vendor_id,
                type: "sale",
                amount: creditAmount,
                balance_after: newBalance,
                reference: `ESCROW-${escrowDoc.id}`,
                description: `Payment released for Order #${orderId}`,
                status: "completed",
                created_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            // 6. Update Order Status (Sync)
            const orderRef = db.collection("orders").doc(orderId);
            transaction.update(orderRef, {
                escrow_status: "released",
                status: "completed",
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            });

            // 7. Update Delivery Status (Sync)
            const deliveryRef = db.collection("deliveries").where("order_id", "==", orderId).limit(1);
            const deliverySnap = await transaction.get(deliveryRef);
            if (!deliverySnap.empty) {
                const deliveryDoc = deliverySnap.docs[0];
                transaction.update(deliveryDoc.ref, {
                    delivery_status: "delivered",
                    actual_delivery_date: admin.firestore.FieldValue.serverTimestamp(),
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });

                // Add status history
                const historyRef = db.collection("delivery_status_history").doc();
                transaction.set(historyRef, {
                    delivery_id: deliveryDoc.id,
                    status: "delivered",
                    location: "Delivered",
                    notes: "Delivery confirmed and escrow released",
                    updated_by: "system_escrow_release",
                    created_at: admin.firestore.FieldValue.serverTimestamp()
                });
            }

            // 8. Create escrow release record (audit trail)
            const releaseRef = db.collection("escrow_releases").doc();
            transaction.set(releaseRef, {
                escrow_transaction_id: escrowDoc.id,
                release_type: releaseType || "manual_buyer",
                buyer_confirmed_delivery: true,
                delivery_confirmed_at: admin.firestore.FieldValue.serverTimestamp(),
                release_requested_by: callerUid,
                created_at: admin.firestore.FieldValue.serverTimestamp()
            });

            // 9. If a dispute was open for this order, resolve it
            const disputeRef = db.collection("disputes").where("order_id", "==", orderId).limit(1);
            const disputeSnap = await transaction.get(disputeRef);
            if (!disputeSnap.empty) {
                transaction.update(disputeSnap.docs[0].ref, {
                    status: "resolved",
                    resolution: notes || "Escrow released to vendor by dispute resolution",
                    resolution_outcome: "release_vendor",
                    resolved_by: callerUid,
                    resolved_at: admin.firestore.FieldValue.serverTimestamp()
                });
            }
        });

        // Post-transaction SMS (Safe to do here)
        try {
            // Need to fetch order again or use what we had? We didn't keep order data out of transaction scope.
            // Let's just fetch the buyer profile directly since we have buyer_id from inputs? 
            // Wait, we don't have buyer_id in inputs. We have it in `escrowData` but that was inside transaction.

            // To be efficient, let's just do a quick lookup or rely on a separate trigger.
            // For now, let's do a quick lookup of the order to get buyer_id.
            const orderSnap = await db.collection("orders").doc(orderId).get();
            const orderData = orderSnap.data();

            const buyerId = orderData?.buyer_id || orderData?.user_id;
            if (buyerId) {
                const profileSnap = await db.collection("profiles").doc(buyerId).get();
                const profileData = profileSnap.data();
                const buyerPhone = profileData?.phone;

                if (buyerPhone) {
                    const message = `Order Delivered! Your order #${orderId} has been confirmed delivered. Thank you for shopping with Nimex.`;
                    await sendSmsViaTermii(buyerPhone, message);
                }
            }
        } catch (smsError) {
            console.error("Failed to send delivery SMS to buyer:", smsError);
        }

        res.json({ success: true, message: "Escrow released successfully" });
    });
});

/**
 * Refund Escrow (Secure Backend Logic)
 * Marks Escrow as refunded and updates Order
 * Note: Actual money refund via Paystack/Flutterwave API is a separate step usually. 
 * This logic handles the SYSTEM state.
 */
export const refundEscrow = functions.https.onRequest(async (req, res) => {
    wrapCors(req, res, async () => {
        // Verify caller is authenticated and authorized
        const decodedToken = await verifyAuthToken(req);
        const callerUid = decodedToken.uid;

        const { orderId, reason } = req.body;

        if (!orderId) throw new Error("Order ID is required");

        // Verify caller is admin or the buyer of this order
        const orderCheck = await db.collection("orders").doc(orderId).get();
        if (!orderCheck.exists) throw { status: 404, message: "Order not found" };
        const orderInfo = orderCheck.data()!;
        const callerProfile = await db.collection("profiles").doc(callerUid).get();
        const isAdmin = callerProfile.exists && callerProfile.data()?.role === "admin";
        const orderBuyerId = orderInfo.buyer_id || orderInfo.user_id;
        if (!isAdmin && callerUid !== orderBuyerId) {
            throw { status: 403, message: "Not authorized to refund this order" };
        }

        const performedByUserId = callerUid;

        await db.runTransaction(async (transaction) => {
            const escrowRef = db.collection("escrow_transactions").where("order_id", "==", orderId).limit(1);
            const escrowSnapshot = await transaction.get(escrowRef);

            if (escrowSnapshot.empty) {
                throw new Error("Escrow transaction not found");
            }

            const escrowDoc = escrowSnapshot.docs[0];
            const escrowData = escrowDoc.data();

            const allowedStatuses = isAdmin ? ["held", "disputed"] : ["held"];
            if (!allowedStatuses.includes(escrowData.status)) {
                throw new Error(`Escrow status is '${escrowData.status}', cannot refund.`);
            }

            // Update Escrow
            transaction.update(escrowDoc.ref, {
                status: "refunded",
                released_at: admin.firestore.FieldValue.serverTimestamp(),
                release_reason: reason || "Refunded",
                refunded_by: performedByUserId
            });

            // Update Order
            const orderRef = db.collection("orders").doc(orderId);
            transaction.update(orderRef, {
                status: "refunded",
                payment_status: "refunded",
                escrow_status: "refunded",
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            });

            // Resolve dispute if open
            const disputeRef = db.collection("disputes").where("order_id", "==", orderId).limit(1);
            const disputeSnap = await transaction.get(disputeRef);
            if (!disputeSnap.empty) {
                transaction.update(disputeSnap.docs[0].ref, {
                    status: "resolved",
                    resolution: reason || "Refunded to buyer by dispute resolution",
                    resolution_outcome: "refund_buyer",
                    resolved_by: performedByUserId,
                    resolved_at: admin.firestore.FieldValue.serverTimestamp()
                });
            }

            // Note: If you need to trigger Paystack Refund API, do it here.
        });

        res.json({ success: true, message: "Escrow refunded/cancelled successfully" });
    });
});


// Helper: Send SMS via Termii
async function sendSmsViaTermii(to: string, message: string) {
    const config = legacyConfig();
    const apiKey = process.env.TERMII_API_KEY || config.termii?.api_key;
    const baseUrl = process.env.TERMII_BASE_URL || config.termii?.base_url || "https://v3.api.termii.com";
    const senderId = process.env.TERMII_SENDER_ID || config.termii?.sender_id || "NIMEX";

    if (!apiKey) {
        throw new Error("Termii API Key is missing");
    }

    try {
        const payload = {
            to: to,
            from: senderId,
            sms: message,
            type: "plain",
            channel: "generic",
            api_key: apiKey,
        };

        console.log(`Sending Termii SMS to ${to}: ${message}`);
        const response = await axios.post(`${baseUrl}/api/sms/send`, payload);
        console.log("Termii API Response:", response.data);
        return response.data;
    } catch (error: any) {
        console.error("Termii SMS Error:", error.response?.data || error.message);
        throw new Error(error.response?.data?.message || "Failed to send SMS via Termii");
    }
}

/**
 * Send SMS (Termii) - Callable Function
 * Secure endpoint to send SMS from client
 */
export const sendTermiiSms = functions.https.onCall(async (request: any) => {


    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required to send SMS');
    }

    const data = request.data || request;
    const { to, message } = data;

    if (!to || !message) {
        throw new functions.https.HttpsError('invalid-argument', 'Recipient (to) and message are required');
    }

    // Restrict arbitrary SMS sending from client. Only internal system callers
    // (server-side triggers / admin processes) may use this endpoint.
    const isInternal = data.internal === true && data.secret === process.env.TERMII_INTERNAL_SECRET;
    if (!isInternal) {
        throw new functions.https.HttpsError('permission-denied', 'SMS sending is restricted to internal system callers');
    }

    try {
        const result = await sendSmsViaTermii(to, message);
        return { success: true, data: result };
    } catch (error: any) {
        console.error("Termii send error:", error);
        throw new functions.https.HttpsError('internal', error.message || "Failed to send SMS");
    }
});

/**
 * Send Email (Resend) - Callable Function
 * Secure endpoint to send transactional emails from the client via the Resend API.
 */
export const sendEmail = functions.https.onCall(async (request: any) => {


    if (!request.auth) {
        throw new functions.https.HttpsError('unauthenticated', 'Authentication required to send email');
    }

    const data = request.data || request;
    const { to, subject, html } = data;

    if (!to || !subject || !html) {
        throw new functions.https.HttpsError('invalid-argument', 'Recipient (to), subject, and html content are required');
    }

    const apiKey = process.env.RESEND_API_KEY || legacyConfig().resend?.api_key;

    if (!apiKey) {
        throw new functions.https.HttpsError('failed-precondition', 'Resend API key not configured. Set RESEND_API_KEY in environment variables.');
    }

    const fromEmail = process.env.RESEND_FROM_EMAIL || 'NIMEX <noreply@nimex.ng>';

    try {
        await axios.post('https://api.resend.com/emails', {
            from: fromEmail,
            to: Array.isArray(to) ? to : [to],
            subject,
            html,
        }, {
            headers: {
                'Authorization': `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
            },
        });

        return { success: true };
    } catch (error: any) {
        console.error("Resend error:", error.response?.data || error.message);
        throw new functions.https.HttpsError('internal', "Failed to send email via Resend");
    }
});


/**
 * Send Branded Password Reset Email via Resend
 * Uses Firebase Admin SDK to generate the reset link, then delivers a
 * NIMEX-branded HTML email via Resend instead of Firebase's default email.
 *
 * This function is PUBLIC (no auth required) because the user requesting
 * a reset is by definition not logged in.
 */
export const sendPasswordResetEmailCustom = functions.https.onCall(async (request: any) => {


    const data = request.data || request;
    const { email } = data;

    if (!email || typeof email !== 'string') {
        throw new functions.https.HttpsError('invalid-argument', 'A valid email address is required.');
    }

    const apiKey     = process.env.RESEND_API_KEY     || legacyConfig().resend?.api_key;
    const fromEmail  = process.env.RESEND_FROM_EMAIL  || 'NIMEX <noreply@nimex.ng>';
    const appUrl     = (process.env.APP_URL           || 'https://nimex.ng').replace(/\/$/, '');

    if (!apiKey) {
        // Fall through gracefully — Firebase will send its own default reset email as a backup
        console.warn('RESEND_API_KEY not configured; falling back to Firebase default reset email');
        throw new functions.https.HttpsError('failed-precondition', 'Resend API key not configured.');
    }

    try {
        // Generate the one-time Firebase password reset link via Admin SDK
        const resetLink = await admin.auth().generatePasswordResetLink(email, {
            url: `${appUrl}/reset-password`,
            handleCodeInApp: false,
        });

        const year = new Date().getFullYear();

        const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reset Your NIMEX Password</title>
</head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;background-color:#f8fafc;">
  <div style="max-width:600px;margin:0 auto;padding:40px 20px;">
    <div style="background:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 4px 6px rgba(0,0,0,0.08);">

      <!-- Header -->
      <div style="background:linear-gradient(135deg,#006400 0%,#008000 100%);padding:36px 30px;text-align:center;">
        <h1 style="color:#ffffff;margin:0;font-size:30px;letter-spacing:-0.5px;">NIMEX</h1>
        <p style="color:rgba(255,255,255,0.85);margin:8px 0 0;font-size:15px;">Nigeria's Trusted Marketplace</p>
      </div>

      <!-- Body -->
      <div style="padding:36px 30px;">
        <h2 style="color:#1e293b;margin:0 0 12px;font-size:22px;">Reset Your Password</h2>
        <p style="color:#475569;margin:0 0 24px;line-height:1.6;font-size:15px;">
          We received a request to reset the password for your NIMEX account associated with this email address.
          Click the button below to choose a new password.
        </p>

        <div style="text-align:center;margin:32px 0;">
          <a href="${resetLink}"
             style="display:inline-block;background:#006400;color:#ffffff;padding:15px 36px;border-radius:8px;text-decoration:none;font-weight:600;font-size:16px;letter-spacing:0.2px;">
            Reset Password
          </a>
        </div>

        <p style="color:#64748b;font-size:14px;line-height:1.6;margin:0 0 12px;">
          This link will expire in <strong>1 hour</strong>. If you didn't request a password reset, you can safely ignore this email — your password will remain unchanged.
        </p>

        <div style="background:#f1f5f9;border-radius:8px;padding:16px;margin-top:24px;">
          <p style="color:#64748b;font-size:12px;margin:0 0 6px;">Or copy and paste this link into your browser:</p>
          <p style="color:#006400;font-size:12px;margin:0;word-break:break-all;">${resetLink}</p>
        </div>
      </div>

      <!-- Footer -->
      <div style="background:#f8fafc;padding:20px 30px;text-align:center;border-top:1px solid #e2e8f0;">
        <p style="margin:0;color:#94a3b8;font-size:13px;">
          Need help? Contact us at
          <a href="mailto:support@nimex.ng" style="color:#006400;text-decoration:none;">support@nimex.ng</a>
        </p>
        <p style="margin:8px 0 0;color:#cbd5e1;font-size:12px;">&copy; ${year} NIMEX. All rights reserved.</p>
      </div>
    </div>
  </div>
</body>
</html>`;

        await axios.post('https://api.resend.com/emails', {
            from: fromEmail,
            to:   [email],
            subject: 'Reset Your NIMEX Password',
            html,
        }, {
            headers: {
                'Authorization':  `Bearer ${apiKey}`,
                'Content-Type':   'application/json',
            },
        });

        console.log(`Password reset email sent via Resend to: ${email}`);
        return { success: true };
    } catch (error: any) {
        // auth/user-not-found — don't reveal whether the account exists
        if (error?.errorInfo?.code === 'auth/user-not-found') {
            console.info(`Password reset requested for non-existent email (silenced): ${email}`);
            return { success: true };
        }
        console.error('sendPasswordResetEmailCustom error:', error.response?.data || error.message);
        throw new functions.https.HttpsError('internal', 'Failed to send password reset email.');
    }
});


// Export Flutterwave Functions
import * as flw from './flutterwave';
export const initializeFlutterwavePayment = flw.initializeFlutterwavePayment;

// Export Notification Functions
import * as notifications from './notifications';
export const onOrderCreateNotifyVendor = notifications.onOrderCreateNotifyVendor;
export const onOrderStatusUpdateNotifyBuyer = notifications.onOrderStatusUpdateNotifyBuyer;
export const onChatMessageNotifyRecipient = notifications.onChatMessageNotifyRecipient;
export const verifyFlutterwavePayment = flw.verifyFlutterwavePayment;
export const createFlutterwaveVirtualAccount = flw.createFlutterwaveVirtualAccount;
export const createFlutterwaveSubaccount = flw.createFlutterwaveSubaccount;
export const requestFlutterwaveWithdrawal = flw.requestFlutterwaveWithdrawal;
export const approveFlutterwaveWithdrawal = flw.approveFlutterwaveWithdrawal;
export const rejectFlutterwaveWithdrawal = flw.rejectFlutterwaveWithdrawal;
export const getFlutterwaveBankList = flw.getFlutterwaveBankList;
export const resolveFlutterwaveAccount = flw.resolveFlutterwaveAccount;

// Export Terminal Africa Functions
import * as terminal from './terminal';
export const getTerminalRates = terminal.getTerminalRates;
export const createTerminalShipment = terminal.createTerminalShipment;
export const quickTerminalShipment = terminal.quickTerminalShipment;
export const trackTerminalShipment = terminal.trackTerminalShipment;
export const getTerminalCarriers = terminal.getTerminalCarriers;
export const terminalWebhook = terminal.terminalWebhook;

// Export GIGL Logistics Functions
import * as gigl from './gigl';
export const getGiglPrice = gigl.getGiglPrice;
export const trackGiglShipment = gigl.trackGiglShipment;
export const createGiglDropoff = gigl.createGiglDropoff;
export const syncGiglDeliveryStatus = gigl.syncGiglDeliveryStatus;
export const giglWebhook = gigl.giglWebhook;

// Export Google Maps proxy functions
import * as googleMaps from './googleMaps';
export const searchPlaces = googleMaps.searchPlaces;
export const getPlaceDetails = googleMaps.getPlaceDetails;
export const geocodeAddress = googleMaps.geocodeAddress;
export const getDistanceMatrix = googleMaps.getDistanceMatrix;
export const getAutocompleteSuggestions = googleMaps.getAutocompleteSuggestions;

// Export Referral Admin Functions
import * as referrals from './referrals';
export const approveReferralCommission = referrals.approveReferralCommission;
export const rejectReferralCommission = referrals.rejectReferralCommission;
export const markReferralCommissionPaid = referrals.markReferralCommissionPaid;

// Export Account Deletion Functions
import * as accountDeletion from './accountDeletion';
export const deleteUserAccount = accountDeletion.deleteUserAccount;

// Export Notification & Rating Triggers
export {
    onReviewCreatedUpdateRatingsAndNotify,
    onDisputeCreatedNotifyAdmin,
    onKycCreatedNotifyAdmin,
} from './notifications';
