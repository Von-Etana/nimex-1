import * as functions from "firebase-functions";
import axios, { AxiosInstance } from "axios";
import * as admin from "firebase-admin";
import { createInAppNotification, sendPushNotification, notifyAdmins } from "./notifications";

// Use existing admin app or initialize
const app = admin.apps.length ? admin.app() : admin.initializeApp();
const db = app.firestore();
const legacyConfig = () => {
    try {
        return typeof (functions as any).config === 'function' ? (functions as any).config() : {};
    } catch {
        return {};
    }
};

// Flutterwave API v3 base URL
const FLW_BASE_URL = "https://api.flutterwave.com/v3";

/**
 * Create a configured Flutterwave Axios client
 */
function getFlwClient(): AxiosInstance {
    const secretKey =
        process.env.FLUTTERWAVE_SECRET_KEY ||
        legacyConfig().flutterwave?.secret_key;

    if (!secretKey) {
        throw new functions.https.HttpsError(
            "failed-precondition",
            "Flutterwave secret key not configured. Set FLUTTERWAVE_SECRET_KEY in .env or firebase config."
        );
    }

    return axios.create({
        baseURL: FLW_BASE_URL,
        headers: {
            Authorization: `Bearer ${secretKey}`,
            "Content-Type": "application/json",
        },
    });
}

function requireAuth(request: any): string {
    const uid = request?.auth?.uid;
    if (!uid) {
        throw new functions.https.HttpsError(
            "unauthenticated",
            "Authentication is required to access payment services."
        );
    }
    return uid;
}

// ─── 1. Initialize Payment ──────────────────────────────────────────────────

export const initializeFlutterwavePayment = functions.https.onCall(
    async (request: any) => {


        requireAuth(request);
        const data = request.data || request;
        const { email, amount, tx_ref, redirect_url, customer, metadata } = data;

        if (!email || !amount || !tx_ref) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "email, amount, and tx_ref are required"
            );
        }

        try {
            const client = getFlwClient();
            const response = await client.post("/payments", {
                tx_ref,
                amount,
                currency: "NGN",
                redirect_url:
                    redirect_url || "https://nimex.ng/payment/callback",
                customer: customer || { email },
                meta: (() => {
                    const sanitized: Record<string, string | number> = {};
                    if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
                        for (const [key, value] of Object.entries(metadata)) {
                            if (typeof value === 'string' || typeof value === 'number') {
                                sanitized[key] = value;
                            } else if (Array.isArray(value)) {
                                sanitized[key] = value.map((v) => String(v)).join(',');
                            } else if (value !== null && value !== undefined) {
                                sanitized[key] = String(value);
                            }
                        }
                    }
                    return sanitized;
                })(),
                customizations: {
                    title: "NIMEX Payments",
                    description: "Payment for items in cart",
                    logo: "https://nimex.ng/logo.png",
                },
            });

            return {
                success: true,
                data: {
                    link: response.data.data.link,
                    tx_ref,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave payment init error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to initialize payment"
            );
        }
    }
);

// ─── 2. Verify Payment ─────────────────────────────────────────────────────

export const verifyFlutterwavePayment = functions.https.onCall(
    async (request: any) => {


        const callerUid = requireAuth(request);
        const data = request.data || request;
        const { transaction_id } = data;

        if (!transaction_id) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "transaction_id is required"
            );
        }

        try {
            const client = getFlwClient();
            const response = await client.get(
                `/transactions/${transaction_id}/verify`
            );

            const txData = response.data.data;

            if (txData?.status === "successful") {
                const meta = txData.meta || {};
                const txRef = txData.tx_ref;
                const amount = Number(txData.amount || 0);
                const rawIds: string[] = [];
                if (typeof meta.order_ids === "string" && meta.order_ids.trim()) {
                    rawIds.push(...meta.order_ids.split(",").map((s: string) => s.trim()).filter(Boolean));
                } else if (Array.isArray(meta.order_ids)) {
                    rawIds.push(...meta.order_ids.map((s: any) => String(s).trim()).filter(Boolean));
                }
                if (typeof meta.order_id === "string" && meta.order_id.trim()) {
                    rawIds.push(meta.order_id.trim());
                }
                const orderIds = Array.from(new Set(rawIds));

                if (orderIds.length > 0 && txRef) {
                    const existingTx = await db.collection("payment_transactions")
                        .where("payment_reference", "==", txRef)
                        .where("type", "==", "order")
                        .limit(1)
                        .get();

                    if (existingTx.empty) {
                        for (const orderId of orderIds) {
                            const orderRef = db.collection("orders").doc(orderId);
                            const orderDoc = await orderRef.get();
                            if (!orderDoc.exists) continue;

                            const orderData = orderDoc.data()!;
                            const orderAmount = orderIds.length > 1 && Number(orderData.total_amount) > 0
                                ? Number(orderData.total_amount)
                                : amount;

                            await orderRef.update({
                                payment_status: "paid",
                                status: orderData.status === "pending" ? "confirmed" : orderData.status,
                                payment_reference: txRef,
                                payment_method: "flutterwave",
                                payment_date: admin.firestore.FieldValue.serverTimestamp(),
                                updated_at: admin.firestore.FieldValue.serverTimestamp(),
                            });

                            if (!orderData.escrow_id) {
                                const escrowRef = await db.collection("escrow_transactions").add({
                                    order_id: orderId,
                                    buyer_id: orderData.buyer_id || orderData.user_id || callerUid,
                                    vendor_id: orderData.vendor_id,
                                    total_amount: orderAmount,
                                    amount: orderAmount,
                                    platform_fee: Math.round(orderAmount * 0.05 * 100) / 100,
                                    vendor_amount: Math.round(orderAmount * 0.95 * 100) / 100,
                                    status: "held",
                                    held_at: admin.firestore.FieldValue.serverTimestamp(),
                                    created_at: admin.firestore.FieldValue.serverTimestamp(),
                                });

                                await orderRef.update({
                                    escrow_id: escrowRef.id,
                                    escrow_status: "held",
                                });
                            }

                            // Decrement product stock atomically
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
                                            if (!productDoc.exists) continue;
                                            const currentStock = Number(productDoc.data()?.stock_quantity ?? productDoc.data()?.stockQuantity ?? 0);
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
                                console.error("Failed to decrement stock in verifyFlutterwavePayment:", stockError);
                            }

                            // Notify Buyer & Vendor of confirmed payment
                            const buyerId = orderData.buyer_id || orderData.user_id || callerUid;
                            const orderNumber = orderData.order_number || orderId;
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
                            if (orderData.vendor_id) {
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

                        await db.collection("payment_transactions").add({
                            amount,
                            payment_status: "paid",
                            payment_method: "flutterwave",
                            payment_reference: txRef,
                            created_at: admin.firestore.FieldValue.serverTimestamp(),
                            order_id: orderIds[0],
                            order_ids: orderIds,
                            buyer_id: callerUid,
                            type: "order",
                            description: `Order Payment - ${orderIds.join(", ")}`,
                            customer_email: txData.customer?.email || "",
                        });
                    }
                }
            }

            return {
                success: txData.status === "successful",
                data: {
                    status: txData.status,
                    amount: txData.amount,
                    currency: txData.currency,
                    tx_ref: txData.tx_ref,
                    flw_ref: txData.flw_ref,
                    customer: txData.customer,
                    meta: txData.meta,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave verify error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to verify payment"
            );
        }
    }
);

// ─── 3. Create Virtual Account (NUBAN) ─────────────────────────────────────

export const createFlutterwaveVirtualAccount = functions.https.onCall(
    async (request: any) => {


        requireAuth(request);
        const data = request.data || request;
        const {
            email,
            tx_ref,
            is_permanent,
            bvn,
            phonenumber,
            firstname,
            lastname,
            narration,
        } = data;

        if (!email || !tx_ref || !bvn) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "email, tx_ref, and bvn are required"
            );
        }

        try {
            const client = getFlwClient();
            const response = await client.post("/virtual-account-numbers", {
                email,
                tx_ref,
                is_permanent: is_permanent ?? true,
                bvn,
                phonenumber,
                firstname,
                lastname,
                narration: narration || "NIMEX Vendor Wallet",
            });

            const acctData = response.data.data;
            return {
                success: true,
                data: {
                    account_number: acctData.account_number,
                    bank_name: acctData.bank_name,
                    order_ref: acctData.order_ref,
                    flw_ref: acctData.flw_ref,
                    expiry_date: acctData.expiry_date,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave virtual account error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to create virtual account"
            );
        }
    }
);

// ─── 4. Create Subaccount (Vendor Wallet) ───────────────────────────────────

export const createFlutterwaveSubaccount = functions.https.onCall(
    async (request: any) => {


        requireAuth(request);
        const data = request.data || request;
        const {
            business_name,
            business_email,
            business_mobile,
            account_bank,
            account_number,
            country,
        } = data;

        if (!business_name || !business_email || !account_bank || !account_number) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "business_name, business_email, account_bank, and account_number are required"
            );
        }

        try {
            const client = getFlwClient();
            const response = await client.post("/subaccounts", {
                business_name,
                business_email,
                business_mobile: business_mobile || "",
                account_bank,
                account_number,
                country: country || "NG",
                split_type: "percentage",
                split_value: 0.95, // Vendor gets 95%, platform keeps 5%
            });

            const subData = response.data.data;
            return {
                success: true,
                data: {
                    subaccount_id: subData.subaccount_id || subData.id,
                    account_number: subData.account_number,
                    bank_name: subData.bank_name,
                    account_name: subData.full_name || business_name,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave subaccount error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to create subaccount"
            );
        }
    }
);

// ─── 5. Request Withdrawal (Create Pending Payout) ─────────────────────────

export const requestFlutterwaveWithdrawal = functions.https.onCall(
    async (request: any) => {


        // 1. Verify Authentication
        if (!request.auth || !request.auth.uid) {
            throw new functions.https.HttpsError(
                "unauthenticated",
                "Authentication required to request withdrawal"
            );
        }
        
        const vendorId = request.auth.uid;
        const data = request.data || request;
        const { account_bank, bank_code, bank_name, account_number, amount, narration, reference } = data;
        const finalBankCode = bank_code || account_bank;

        if (!finalBankCode || !account_number || !amount) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "Bank code, account_number, and amount are required"
            );
        }

        if (amount <= 0) {
             throw new functions.https.HttpsError(
                "invalid-argument",
                "Amount must be greater than zero"
            );
        }

        const payoutReference = reference || `NIMEX-WDL-${Date.now()}`;
        let payoutDocId = '';

        try {
            // 2. Transaction to check balance and deduct atomically
            await db.runTransaction(async (transaction) => {
                const vendorRef = db.collection("vendors").doc(vendorId);
                const vendorSnap = await transaction.get(vendorRef);

                if (!vendorSnap.exists) {
                    throw new functions.https.HttpsError("not-found", "Vendor record not found");
                }

                const vendorData = vendorSnap.data();
                const currentBalance = vendorData?.wallet_balance || 0;

                if (currentBalance < amount) {
                    throw new functions.https.HttpsError(
                        "failed-precondition",
                        "Insufficient wallet balance"
                    );
                }

                // Deduct balance
                transaction.update(vendorRef, {
                    wallet_balance: currentBalance - amount,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });

                // Create payout record
                const payoutRef = db.collection("payouts").doc();
                payoutDocId = payoutRef.id;
                transaction.set(payoutRef, {
                    vendor_id: vendorId,
                    amount: amount,
                    bank_code: finalBankCode,
                    bank_name: bank_name || finalBankCode,
                    account_number: account_number,
                    account_name: vendorData?.business_name || "Vendor",
                    status: "pending",
                    reference: payoutReference,
                    requested_at: admin.firestore.FieldValue.serverTimestamp(),
                    created_at: new Date().toISOString()
                });

                // Create wallet transaction record
                const walletTxRef = db.collection("wallet_transactions").doc();
                transaction.set(walletTxRef, {
                    vendor_id: vendorId,
                    type: "withdrawal",
                    amount: amount,
                    balance_after: currentBalance - amount,
                    reference: payoutReference,
                    description: narration || `Withdrawal to ${bank_name || finalBankCode} account`,
                    status: "pending",
                    created_at: admin.firestore.FieldValue.serverTimestamp()
                });
            });

            await createInAppNotification(
                vendorId,
                "withdrawal_requested",
                "Withdrawal Request Submitted",
                `Your withdrawal request for ₦${amount.toLocaleString()} is pending admin approval.`,
                { payoutId: payoutDocId, reference: payoutReference, amount }
            );
            await notifyAdmins(
                "withdrawal_request",
                "New Vendor Withdrawal Request",
                `A vendor requested a withdrawal of ₦${amount.toLocaleString()} (${bank_name || finalBankCode}).`,
                { payoutId: payoutDocId, vendorId, amount }
            );

            return {
                success: true,
                data: {
                    payoutId: payoutDocId,
                    reference: payoutReference,
                    status: "pending",
                    amount: amount,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave request withdrawal error:", error);
            if (error instanceof functions.https.HttpsError) {
                throw error;
            }
            throw new functions.https.HttpsError(
                "internal",
                error.message || "Failed to request withdrawal"
            );
        }
    }
);

// ─── 5b. Approve Withdrawal (Trigger Payout via Flutterwave) ───────────────

export const approveFlutterwaveWithdrawal = functions.https.onCall(
    async (request: any) => {


        // 1. Verify Authentication
        if (!request.auth || !request.auth.uid) {
            throw new functions.https.HttpsError(
                "unauthenticated",
                "Authentication required to approve withdrawal"
            );
        }

        // 2. Verify Admin Role
        const callerProfile = await db.collection("profiles").doc(request.auth.uid).get();
        const isAdmin = callerProfile.exists && callerProfile.data()?.role === "admin";
        if (!isAdmin) {
            throw new functions.https.HttpsError(
                "permission-denied",
                "Only administrators can approve payouts."
            );
        }

        const data = request.data || request;
        const { payoutId } = data;

        if (!payoutId) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "payoutId is required"
            );
        }

        let payoutData: any = null;

        try {
            // 3. Update Payout and Wallet Transaction to 'processing'
            await db.runTransaction(async (transaction) => {
                const payoutRef = db.collection("payouts").doc(payoutId);
                const payoutSnap = await transaction.get(payoutRef);

                if (!payoutSnap.exists) {
                    throw new functions.https.HttpsError("not-found", "Payout request not found");
                }

                payoutData = payoutSnap.data();
                if (payoutData.status !== "pending") {
                    throw new functions.https.HttpsError(
                        "failed-precondition",
                        `Payout request is not pending (current status: ${payoutData.status})`
                    );
                }

                // Update payout status to processing
                transaction.update(payoutRef, {
                    status: "processing",
                    approved_at: admin.firestore.FieldValue.serverTimestamp(),
                    approved_by: request.auth.uid,
                });

                // Find corresponding wallet transaction
                const walletTxQuery = db.collection("wallet_transactions")
                    .where("reference", "==", payoutData.reference)
                    .limit(1);
                const walletTxSnap = await transaction.get(walletTxQuery);

                if (!walletTxSnap.empty) {
                    transaction.update(walletTxSnap.docs[0].ref, {
                        status: "processing",
                    });
                }
            });

            // 4. Call Flutterwave Transfers API
            const client = getFlwClient();
            const response = await client.post("/transfers", {
                account_bank: payoutData.bank_code || payoutData.bank_name,
                account_number: payoutData.account_number,
                amount: payoutData.amount,
                narration: `NIMEX Payout - ${payoutData.reference}`,
                currency: "NGN",
                reference: payoutData.reference,
            });

            const txData = response.data.data;

            await db.collection("payouts").doc(payoutId).update({
                transfer_reference: txData.reference,
                transfer_id: txData.id,
                updated_at: admin.firestore.FieldValue.serverTimestamp()
            });

            await createInAppNotification(
                payoutData.vendor_id,
                "withdrawal_approved",
                "Withdrawal Approved ✅",
                `Your withdrawal of ₦${Number(payoutData.amount).toLocaleString()} has been approved and is being processed.`,
                { payoutId, reference: txData.reference, amount: payoutData.amount }
            );
            await sendPushNotification(
                payoutData.vendor_id,
                "Withdrawal Approved ✅",
                `Your ₦${Number(payoutData.amount).toLocaleString()} payout is being processed.`,
                { payoutId, type: "withdrawal_approved" }
            );

            return {
                success: true,
                data: {
                    id: txData.id,
                    reference: txData.reference,
                    status: txData.status,
                    amount: txData.amount,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave payout approval error:", error?.response?.data || error.message);

            // 5. Refund if the API call failed immediately
            if (payoutData) {
                try {
                    await db.runTransaction(async (transaction) => {
                        const vendorRef = db.collection("vendors").doc(payoutData.vendor_id);
                        const payoutRef = db.collection("payouts").doc(payoutId);
                        
                        const vendorSnap = await transaction.get(vendorRef);
                        const currentBalance = vendorSnap.data()?.wallet_balance || 0;

                        transaction.update(vendorRef, {
                            wallet_balance: currentBalance + payoutData.amount,
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        });
                        
                        transaction.update(payoutRef, {
                            status: "failed",
                            failure_reason: error?.response?.data?.message || error.message || "Failed to initiate Flutterwave transfer",
                            updated_at: admin.firestore.FieldValue.serverTimestamp()
                        });

                        // Update wallet transaction to failed
                        const walletTxQuery = db.collection("wallet_transactions")
                            .where("reference", "==", payoutData.reference)
                            .limit(1);
                        const walletTxSnap = await transaction.get(walletTxQuery);

                        if (!walletTxSnap.empty) {
                            transaction.update(walletTxSnap.docs[0].ref, {
                                status: "failed",
                                balance_after: currentBalance + payoutData.amount,
                            });
                        }
                    });
                    console.log(`Refunded ${payoutData.amount} to vendor ${payoutData.vendor_id} after failed transfer API call`);
                    await createInAppNotification(
                        payoutData.vendor_id,
                        "withdrawal_failed",
                        "Withdrawal Failed — Balance Refunded",
                        `Your ₦${Number(payoutData.amount).toLocaleString()} payout failed and has been refunded to your wallet.`,
                        { payoutId, amount: payoutData.amount }
                    );
                    await notifyAdmins(
                        "withdrawal_failed",
                        "Vendor Payout Transfer Failed",
                        `Flutterwave transfer failed for payout ${payoutId} (₦${Number(payoutData.amount).toLocaleString()}). Vendor wallet refunded.`,
                        { payoutId, vendorId: payoutData.vendor_id, amount: payoutData.amount }
                    );
                } catch (refundError) {
                    console.error("CRITICAL: Failed to refund vendor after approval API error:", refundError);
                }
            }

            if (error instanceof functions.https.HttpsError) {
                throw error;
            }

            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to process withdrawal approval"
            );
        }
    }
);

// ─── 5c. Reject Withdrawal (Refund Vendor Balance) ─────────────────────────

export const rejectFlutterwaveWithdrawal = functions.https.onCall(
    async (request: any) => {


        // 1. Verify Authentication
        if (!request.auth || !request.auth.uid) {
            throw new functions.https.HttpsError(
                "unauthenticated",
                "Authentication required to reject withdrawal"
            );
        }

        // 2. Verify Admin Role
        const callerProfile = await db.collection("profiles").doc(request.auth.uid).get();
        const isAdmin = callerProfile.exists && callerProfile.data()?.role === "admin";
        if (!isAdmin) {
            throw new functions.https.HttpsError(
                "permission-denied",
                "Only administrators can reject payouts."
            );
        }

        const data = request.data || request;
        const { payoutId, reason } = data;

        if (!payoutId) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "payoutId is required"
            );
        }

        try {
            let rejectedPayoutData: any = null;
            await db.runTransaction(async (transaction) => {
                const payoutRef = db.collection("payouts").doc(payoutId);
                const payoutSnap = await transaction.get(payoutRef);

                if (!payoutSnap.exists) {
                    throw new functions.https.HttpsError("not-found", "Payout request not found");
                }

                const payoutData = payoutSnap.data();
                if (!payoutData) {
                    throw new functions.https.HttpsError("not-found", "Payout request data is empty");
                }
                rejectedPayoutData = payoutData;
                if (payoutData.status !== "pending") {
                    throw new functions.https.HttpsError(
                        "failed-precondition",
                        `Payout request is not pending (current status: ${payoutData.status})`
                    );
                }

                // 3. Refund the vendor's wallet balance
                const vendorRef = db.collection("vendors").doc(payoutData.vendor_id);
                const vendorSnap = await transaction.get(vendorRef);
                const currentBalance = vendorSnap.data()?.wallet_balance || 0;

                transaction.update(vendorRef, {
                    wallet_balance: currentBalance + payoutData.amount,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });

                // Update payout status to rejected
                transaction.update(payoutRef, {
                    status: "failed",
                    failure_reason: reason || "Rejected by administrator",
                    rejected_at: admin.firestore.FieldValue.serverTimestamp(),
                    rejected_by: request.auth.uid,
                    updated_at: admin.firestore.FieldValue.serverTimestamp()
                });

                // Find corresponding wallet transaction
                const walletTxQuery = db.collection("wallet_transactions")
                    .where("reference", "==", payoutData.reference)
                    .limit(1);
                const walletTxSnap = await transaction.get(walletTxQuery);

                if (!walletTxSnap.empty) {
                    transaction.update(walletTxSnap.docs[0].ref, {
                        status: "failed",
                        balance_after: currentBalance + payoutData.amount,
                        description: `Rejected: ${reason || "Withdrawal rejected by admin"}`
                    });
                }
            });

            if (rejectedPayoutData?.vendor_id) {
                await createInAppNotification(
                    rejectedPayoutData.vendor_id,
                    "withdrawal_rejected",
                    "Withdrawal Rejected — Balance Refunded",
                    `Your withdrawal of ₦${Number(rejectedPayoutData.amount).toLocaleString()} was rejected (${reason || "Rejected by admin"}) and refunded to your wallet.`,
                    { payoutId, amount: rejectedPayoutData.amount, reason: reason || "" }
                );
                await sendPushNotification(
                    rejectedPayoutData.vendor_id,
                    "Withdrawal Rejected",
                    `Your ₦${Number(rejectedPayoutData.amount).toLocaleString()} withdrawal was rejected and refunded.`,
                    { payoutId, type: "withdrawal_rejected" }
                );
            }

            return { success: true };
        } catch (error: any) {
            console.error("Flutterwave payout rejection error:", error);
            if (error instanceof functions.https.HttpsError) {
                throw error;
            }
            throw new functions.https.HttpsError(
                "internal",
                error.message || "Failed to process withdrawal rejection"
            );
        }
    }
);

// ─── 6. Get Bank List ───────────────────────────────────────────────────────

export const getFlutterwaveBankList = functions.https.onCall(
    async (request: any) => {


        requireAuth(request);
        const data = request.data || request;
        const country = data?.country || "NG";

        try {
            const client = getFlwClient();
            const response = await client.get(`/banks/${country}`);

            const banks = response.data.data.map((bank: any) => ({
                name: bank.name,
                code: bank.code,
            }));

            return { success: true, banks };
        } catch (error: any) {
            console.error("Flutterwave bank list error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to fetch bank list"
            );
        }
    }
);

// ─── 7. Resolve Account Number ──────────────────────────────────────────────

export const resolveFlutterwaveAccount = functions.https.onCall(
    async (request: any) => {


        requireAuth(request);
        const data = request.data || request;
        const { account_number, account_bank } = data;

        if (!account_number || !account_bank) {
            throw new functions.https.HttpsError(
                "invalid-argument",
                "account_number and account_bank are required"
            );
        }

        try {
            const client = getFlwClient();
            const response = await client.post("/accounts/resolve", {
                account_number,
                account_bank,
            });

            const acctData = response.data.data;
            return {
                success: true,
                data: {
                    account_name: acctData.account_name,
                    account_number: acctData.account_number,
                },
            };
        } catch (error: any) {
            console.error("Flutterwave resolve error:", error?.response?.data || error.message);
            throw new functions.https.HttpsError(
                "internal",
                error?.response?.data?.message || error.message || "Failed to resolve account"
            );
        }
    }
);
