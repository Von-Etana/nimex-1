import * as admin from 'firebase-admin';
import { onDocumentCreated, onDocumentUpdated } from 'firebase-functions/v2/firestore';
import axios from 'axios';

const app = admin.apps.length ? admin.app() : admin.initializeApp();
const db = app.firestore();

/**
 * Send In-App Notification (saved to Firestore 'notifications' collection)
 */
export async function createInAppNotification(
  userId: string,
  type: string,
  title: string,
  message: string,
  data: Record<string, any> = {}
) {
  if (!userId) return;
  try {
    const notifId = `notif_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
    await db.collection('notifications').doc(notifId).set({
      id: notifId,
      user_id: userId,
      type,
      title,
      message,
      data,
      is_read: false,
      created_at: admin.firestore.FieldValue.serverTimestamp(),
    });
  } catch (err) {
    console.error('Error creating in-app notification:', err);
  }
}

/**
 * Send Push Notification to a user via Native Firebase Cloud Messaging (FCM)
 * with automatic fallback to Expo Push API for ExponentPushTokens.
 */
export async function sendPushNotification(userId: string, title: string, body: string, data: any = {}) {
  try {
    const profileSnap = await db.collection('profiles').doc(userId).get();
    const profile = profileSnap.data();

    if (!profile || !profile.fcm_tokens || profile.fcm_tokens.length === 0) {
      console.log(`No push tokens found for user ${userId}`);
      return;
    }

    const rawTokens: string[] = Array.from(new Set(profile.fcm_tokens.filter(Boolean)));
    const fcmTokens: string[] = [];
    const expoTokens: string[] = [];

    rawTokens.forEach(token => {
      if (token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[')) {
        expoTokens.push(token);
      } else {
        fcmTokens.push(token);
      }
    });

    // Stringify data values for FCM protocol requirement
    const stringifiedData: Record<string, string> = {};
    Object.entries(data || {}).forEach(([k, v]) => {
      stringifiedData[k] = typeof v === 'string' ? v : JSON.stringify(v);
    });

    // 1. Native Firebase Cloud Messaging (Direct, Free, Fast)
    if (fcmTokens.length > 0) {
      try {
        const fcmResponse = await admin.messaging().sendEachForMulticast({
          tokens: fcmTokens,
          notification: {
            title,
            body,
          },
          data: stringifiedData,
          android: {
            priority: 'high',
            notification: {
              sound: 'default',
              channelId: 'default',
            },
          },
          apns: {
            payload: {
              aps: {
                sound: 'default',
              },
            },
          },
        });

        console.log(`FCM sent to ${userId}: ${fcmResponse.successCount} succeeded, ${fcmResponse.failureCount} failed.`);

        // Prune stale or invalid tokens automatically
        if (fcmResponse.failureCount > 0) {
          const tokensToRemove: string[] = [];
          fcmResponse.responses.forEach((resp, idx) => {
            if (!resp.success && resp.error) {
              const code = resp.error.code;
              if (
                code === 'messaging/registration-token-not-registered' ||
                code === 'messaging/invalid-registration-token'
              ) {
                tokensToRemove.push(fcmTokens[idx]);
              }
            }
          });

          if (tokensToRemove.length > 0) {
            await db.collection('profiles').doc(userId).update({
              fcm_tokens: admin.firestore.FieldValue.arrayRemove(...tokensToRemove),
            });
            console.log(`Pruned ${tokensToRemove.length} stale FCM tokens for user ${userId}`);
          }
        }
      } catch (fcmErr) {
        console.error(`Error sending native FCM push to user ${userId}:`, fcmErr);
      }
    }

    // 2. Expo Push Service Fallback
    if (expoTokens.length > 0) {
      try {
        const expoMessages = expoTokens.map(token => ({
          to: token,
          sound: 'default',
          title,
          body,
          data,
        }));

        await axios.post('https://exp.host/--/api/v2/push/send', expoMessages, {
          headers: {
            'Accept': 'application/json',
            'Accept-encoding': 'gzip, deflate',
            'Content-Type': 'application/json',
          },
        });
        console.log(`Expo push sent to ${userId} (${expoTokens.length} tokens)`);
      } catch (expoErr: any) {
        console.error(`Error sending Expo push fallback to user ${userId}:`, expoErr.response?.data || expoErr.message);
      }
    }
  } catch (error: any) {
    console.error('Error in sendPushNotification:', error);
  }
}

/**
 * Trigger: Notify Vendor on New Order
 */
export const onOrderCreateNotifyVendor = onDocumentCreated('orders/{orderId}', async (event) => {
  const order = event.data?.data();
  if (!order) return;

  const vendorId = order.vendor_id;
  const orderNumber = order.order_number || event.params.orderId;
  const totalAmount = Number(order.total_amount || 0);

  const title = 'New Order Received! 🛍️';
  const body = `You have a new order #${orderNumber} for ₦${totalAmount.toLocaleString()}`;

  // 1. In-App Notification
  await createInAppNotification(vendorId, 'order_placed', title, body, {
    orderId: event.params.orderId,
    orderNumber,
    totalAmount,
  });

  // 2. Push Notification
  await sendPushNotification(vendorId, title, body, {
    orderId: event.params.orderId,
    type: 'new_order',
  });
});

/**
 * Trigger: Order Status Lifecycle Manager & Notifier
 * Automatically handles notifications and escrow state transitions:
 * - shipped: Notifies buyer
 * - delivered: Notifies buyer to inspect order
 * - disputed: Freezes escrow payout & notifies both parties
 * - refunded: Marks escrow as refunded & notifies both parties
 * - completed: Releases escrow funds & credits vendor wallet
 */
export const onOrderStatusUpdateNotifyBuyer = onDocumentUpdated('orders/{orderId}', async (event) => {
  const before = event.data?.before.data();
  const after = event.data?.after.data();

  if (!before || !after || before.status === after.status) return;

  const orderId = event.params.orderId;
  const orderNumber = after.order_number || orderId;
  const buyerId = after.buyer_id || after.user_id;
  const vendorId = after.vendor_id;
  const newStatus = after.status;

  console.log(`Order ${orderId} transitioned: ${before.status} -> ${newStatus}`);

  // ----------------------------------------------------------------------
  // 1. SHIPPED
  // ----------------------------------------------------------------------
  if (newStatus === 'shipped') {
    const title = 'Order Shipped! 🚚';
    const body = `Great news! Your order #${orderNumber} is on the way.`;
    await createInAppNotification(buyerId, 'order_shipped', title, body, { orderId, orderNumber });
    await sendPushNotification(buyerId, title, body, { orderId, type: 'order_status', status: newStatus });
  }

  // ----------------------------------------------------------------------
  // 2. DELIVERED
  // ----------------------------------------------------------------------
  else if (newStatus === 'delivered') {
    const title = 'Order Delivered! 📦';
    const body = `Your order #${orderNumber} has been delivered. Please inspect your items and confirm receipt on NIMEX.`;
    await createInAppNotification(buyerId, 'order_delivered', title, body, { orderId, orderNumber });
    await sendPushNotification(buyerId, title, body, { orderId, type: 'order_status', status: newStatus });
  }

  // ----------------------------------------------------------------------
  // 3. DISPUTED
  // ----------------------------------------------------------------------
  else if (newStatus === 'disputed') {
    // Notify Buyer
    const buyerTitle = 'Dispute Registered ⚠️';
    const buyerBody = `Your dispute for Order #${orderNumber} has been recorded. Escrow funds are paused while an admin reviews your case.`;
    await createInAppNotification(buyerId, 'dispute_opened', buyerTitle, buyerBody, { orderId, orderNumber });
    await sendPushNotification(buyerId, buyerTitle, buyerBody, { orderId, type: 'order_status', status: newStatus });

    // Notify Vendor
    if (vendorId) {
      const vendorTitle = 'Buyer Dispute Alert ⚠️';
      const vendorBody = `A dispute has been logged for Order #${orderNumber}. Escrow payout is frozen pending admin mediation.`;
      await createInAppNotification(vendorId, 'dispute_opened', vendorTitle, vendorBody, { orderId, orderNumber });
      await sendPushNotification(vendorId, vendorTitle, vendorBody, { orderId, type: 'order_status', status: newStatus });
    }

    // Freeze Escrow Transaction in Firestore
    try {
      const escrowSnap = await db.collection('escrow_transactions')
        .where('order_id', '==', orderId)
        .limit(1)
        .get();

      if (!escrowSnap.empty) {
        await escrowSnap.docs[0].ref.update({
          status: 'disputed',
          is_frozen: true,
          disputed_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
        console.log(`Escrow for order ${orderId} marked as disputed/frozen`);
      }
    } catch (e) {
      console.error(`Failed to freeze escrow for disputed order ${orderId}:`, e);
    }
  }

  // ----------------------------------------------------------------------
  // 4. REFUNDED
  // ----------------------------------------------------------------------
  else if (newStatus === 'refunded') {
    const title = 'Order Refunded 💳';
    const buyerBody = `Order #${orderNumber} has been refunded to your payment method.`;
    const vendorBody = `Order #${orderNumber} has been marked as refunded.`;

    await createInAppNotification(buyerId, 'order_refunded', title, buyerBody, { orderId, orderNumber });
    await sendPushNotification(buyerId, title, buyerBody, { orderId, type: 'order_status', status: newStatus });

    if (vendorId) {
      await createInAppNotification(vendorId, 'order_refunded', title, vendorBody, { orderId, orderNumber });
      await sendPushNotification(vendorId, title, vendorBody, { orderId, type: 'order_status', status: newStatus });
    }

    // Update Escrow Transaction to refunded
    try {
      const escrowSnap = await db.collection('escrow_transactions')
        .where('order_id', '==', orderId)
        .limit(1)
        .get();

      if (!escrowSnap.empty) {
        await escrowSnap.docs[0].ref.update({
          status: 'refunded',
          is_frozen: false,
          refunded_at: admin.firestore.FieldValue.serverTimestamp(),
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    } catch (e) {
      console.error(`Failed to update escrow for refunded order ${orderId}:`, e);
    }
  }

  // ----------------------------------------------------------------------
  // 5. COMPLETED (Escrow Release & Wallet Credit)
  // ----------------------------------------------------------------------
  else if (newStatus === 'completed') {
    const buyerTitle = 'Order Completed ✅';
    const buyerBody = `Thank you for confirming receipt of Order #${orderNumber}!`;
    await createInAppNotification(buyerId, 'order_confirmed', buyerTitle, buyerBody, { orderId, orderNumber });
    await sendPushNotification(buyerId, buyerTitle, buyerBody, { orderId, type: 'order_status', status: newStatus });

    if (vendorId) {
      const vendorTitle = 'Escrow Released! 💰';
      const vendorBody = `Order #${orderNumber} is marked completed! Payout has been released to your store wallet.`;
      await createInAppNotification(vendorId, 'escrow_released', vendorTitle, vendorBody, { orderId, orderNumber });
      await sendPushNotification(vendorId, vendorTitle, vendorBody, { orderId, type: 'order_status', status: newStatus });

      // Release Escrow & Credit Vendor Wallet atomically and idempotently
      try {
        const escrowSnap = await db.collection('escrow_transactions')
          .where('order_id', '==', orderId)
          .limit(1)
          .get();

        if (!escrowSnap.empty) {
          const escrowRef = escrowSnap.docs[0].ref;
          const vendorRef = db.collection('vendors').doc(vendorId);

          const releasedAmount = await db.runTransaction(async (t) => {
            const freshEscrow = await t.get(escrowRef);
            if (!freshEscrow.exists) return 0;

            const escrowData = freshEscrow.data()!;
            if (escrowData.status !== 'held') {
              console.log(`Escrow for order ${orderId} is already '${escrowData.status}', skipping duplicate release.`);
              return 0;
            }

            const vendorDoc = await t.get(vendorRef);
            if (!vendorDoc.exists) {
              console.warn(`Vendor ${vendorId} not found when releasing escrow for order ${orderId}`);
              return 0;
            }

            const vendorAmount = Number(escrowData.vendor_amount || (Number(escrowData.total_amount || escrowData.amount || 0) * 0.95));
            const currentBalance = Number(vendorDoc.data()?.wallet_balance || 0);

            t.update(escrowRef, {
              status: 'released',
              is_frozen: false,
              released_at: admin.firestore.FieldValue.serverTimestamp(),
              updated_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            t.update(vendorRef, {
              wallet_balance: currentBalance + vendorAmount,
              updated_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            t.update(db.collection('orders').doc(orderId), {
              escrow_status: 'released',
              updated_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            const txRef = db.collection('wallet_transactions').doc();
            t.set(txRef, {
              vendor_id: vendorId,
              user_id: vendorId,
              order_id: orderId,
              amount: vendorAmount,
              type: 'credit',
              category: 'escrow_payout',
              description: `Escrow payout for Order #${orderNumber}`,
              status: 'completed',
              created_at: admin.firestore.FieldValue.serverTimestamp(),
            });

            return vendorAmount;
          });

          if (releasedAmount > 0) {
            console.log(`Successfully credited vendor ${vendorId} ₦${releasedAmount} for completed order ${orderId}`);
          }
        }
      } catch (e) {
        console.error(`Failed to release escrow and credit wallet for order ${orderId}:`, e);
      }
    }
  }

  // ----------------------------------------------------------------------
  // 6. CANCELLED
  // ----------------------------------------------------------------------
  else if (newStatus === 'cancelled') {
    const title = 'Order Cancelled';
    const body = `Order #${orderNumber} has been cancelled.`;
    await createInAppNotification(buyerId, 'order_cancelled', title, body, { orderId, orderNumber });
    await sendPushNotification(buyerId, title, body, { orderId, type: 'order_status', status: newStatus });

    if (vendorId) {
      await createInAppNotification(vendorId, 'order_cancelled', title, body, { orderId, orderNumber });
      await sendPushNotification(vendorId, title, body, { orderId, type: 'order_status', status: newStatus });
    }
  }
});

/**
 * Trigger: Notify Recipient on New Chat Message
 */
export const onChatMessageNotifyRecipient = onDocumentCreated('chat_messages/{messageId}', async (event) => {
  const message = event.data?.data();
  if (!message) return;

  const chatId = message.conversation_id;
  const senderId = message.sender_id;
  if (!chatId || !senderId) return;

  // Get the conversation to find the other participant.
  const roomSnap = await db.collection('chat_conversations').doc(chatId).get();
  const room = roomSnap.data();

  if (!room) return;

  const recipientId = room.buyer_id === senderId ? room.vendor_id : room.buyer_id;
  if (!recipientId) return;

  // Get sender's name for the notification
  const senderProfileSnap = await db.collection('profiles').doc(senderId).get();
  const senderName = senderProfileSnap.data()?.full_name || 'Someone';

  const title = `New Message from ${senderName}`;
  const body = message.message_text || (message.image_url ? 'Sent an attachment' : 'New message');

  await createInAppNotification(recipientId, 'new_message', title, body, { chatId });
  await sendPushNotification(recipientId, title, body, { chatId, type: 'new_message' });
});

/**
 * Notify all platform administrators (in-app + push)
 */
export async function notifyAdmins(
  type: string,
  title: string,
  message: string,
  data: Record<string, any> = {}
) {
  try {
    const adminSnap = await db.collection('profiles').where('role', '==', 'admin').get();
    if (adminSnap.empty) return;
    await Promise.all(
      adminSnap.docs.map(async (docSnap) => {
        await createInAppNotification(docSnap.id, type, title, message, data);
        await sendPushNotification(docSnap.id, title, message, { ...data, type });
      })
    );
  } catch (err) {
    console.error('Error notifying admins:', err);
  }
}

/**
 * Trigger: Update product & vendor ratings and notify vendor on new review
 */
export const onReviewCreatedUpdateRatingsAndNotify = onDocumentCreated('reviews/{reviewId}', async (event) => {
  const review = event.data?.data();
  if (!review) return;

  const productId = review.product_id;
  const vendorId = review.vendor_id;

  if (productId) {
    try {
      const prodReviewsSnap = await db.collection('reviews').where('product_id', '==', productId).get();
      if (!prodReviewsSnap.empty) {
        const total = prodReviewsSnap.docs.reduce((sum, d) => sum + Number(d.data().rating || 0), 0);
        const avg = Math.round((total / prodReviewsSnap.size) * 10) / 10;
        await db.collection('products').doc(productId).update({
          rating: avg,
          reviews_count: prodReviewsSnap.size,
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
    } catch (err) {
      console.error(`Failed to update product rating for ${productId}:`, err);
    }
  }

  if (vendorId) {
    try {
      const vendorReviewsSnap = await db.collection('reviews').where('vendor_id', '==', vendorId).get();
      if (!vendorReviewsSnap.empty) {
        const total = vendorReviewsSnap.docs.reduce((sum, d) => sum + Number(d.data().rating || 0), 0);
        const avg = Math.round((total / vendorReviewsSnap.size) * 10) / 10;
        await db.collection('vendors').doc(vendorId).update({
          rating: avg,
          total_reviews: vendorReviewsSnap.size,
          updated_at: admin.firestore.FieldValue.serverTimestamp(),
        });
      }

      const rating = Number(review.rating || 5);
      const reviewerName = review.buyer_name || 'A buyer';
      const title = `New ${rating}★ Review`;
      const body = `${reviewerName} left a ${rating}-star review on your product.`;
      await createInAppNotification(vendorId, 'new_review', title, body, {
        productId,
        reviewId: event.params.reviewId,
        rating,
      });
      await sendPushNotification(vendorId, title, body, {
        productId,
        reviewId: event.params.reviewId,
        type: 'new_review',
      });
    } catch (err) {
      console.error(`Failed to update vendor rating / notify vendor ${vendorId}:`, err);
    }
  }
});

/**
 * Trigger: Notify Admins on New Dispute
 */
export const onDisputeCreatedNotifyAdmin = onDocumentCreated('disputes/{disputeId}', async (event) => {
  const dispute = event.data?.data();
  if (!dispute) return;
  const orderId = dispute.order_id || '';
  const reason = dispute.reason || 'Order dispute opened';
  await notifyAdmins(
    'new_dispute',
    'New Order Dispute Filed',
    `Dispute opened for Order #${orderId}: ${reason}`,
    { disputeId: event.params.disputeId, orderId }
  );
});

/**
 * Trigger: Notify Admins on New KYC Submission
 */
export const onKycCreatedNotifyAdmin = onDocumentCreated('kyc_submissions/{submissionId}', async (event) => {
  const kyc = event.data?.data();
  if (!kyc) return;
  const userId = kyc.user_id || '';
  const businessName = kyc.business_name || 'A vendor';
  await notifyAdmins(
    'new_kyc',
    'New KYC Verification Submitted',
    `${businessName} submitted KYC documents for review.`,
    { submissionId: event.params.submissionId, userId }
  );
});
