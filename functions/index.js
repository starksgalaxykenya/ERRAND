const functions = require('firebase-functions');
const axios = require('axios');
const admin = require('firebase-admin');
admin.initializeApp();

// M-Pesa Configuration
const MPESA_CONFIG = {
  consumerKey: process.env.MPESA_CONSUMER_KEY,
  consumerSecret: process.env.MPESA_CONSUMER_SECRET,
  businessShortCode: process.env.BUSINESS_SHORT_CODE,
  passkey: process.env.MPESA_PASSKEY,
  callbackUrl: process.env.CALLBACK_URL,
  accountReference: 'ERRAND',
  transactionDesc: 'Errand Service Payment'
};

// Generate access token
async function getMpesaAccessToken() {
  const auth = Buffer.from(`${MPESA_CONFIG.consumerKey}:${MPESA_CONFIG.consumerSecret}`).toString('base64');
  
  try {
    const response = await axios.get(
      'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
      {
        headers: {
          Authorization: `Basic ${auth}`
        }
      }
    );
    
    return response.data.access_token;
  } catch (error) {
    console.error('Access token error:', error);
    throw error;
  }
}

// STK Push function
exports.initiateMpesaPayment = functions.https.onCall(async (data, context) => {
  // Verify user is authenticated
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User not authenticated');
  }

  const { phoneNumber, amount, accountReference, transactionDesc } = data;
  
  try {
    const accessToken = await getMpesaAccessToken();
    
    const timestamp = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, -3);
    const password = Buffer.from(
      `${MPESA_CONFIG.businessShortCode}${MPESA_CONFIG.passkey}${timestamp}`
    ).toString('base64');
    
    const requestBody = {
      BusinessShortCode: MPESA_CONFIG.businessShortCode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: 'CustomerPayBillOnline',
      Amount: amount,
      PartyA: `254${phoneNumber}`,
      PartyB: MPESA_CONFIG.businessShortCode,
      PhoneNumber: `254${phoneNumber}`,
      CallBackURL: MPESA_CONFIG.callbackUrl,
      AccountReference: accountReference,
      TransactionDesc: transactionDesc
    };
    
    const response = await axios.post(
      'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
      requestBody,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );
    
    // Save payment request to Firestore
    await admin.firestore().collection('mpesa_requests').add({
      userId: context.auth.uid,
      phoneNumber: `254${phoneNumber}`,
      amount: amount,
      checkoutRequestID: response.data.CheckoutRequestID,
      merchantRequestID: response.data.MerchantRequestID,
      accountReference: accountReference,
      status: 'pending',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
    
    return {
      success: true,
      CheckoutRequestID: response.data.CheckoutRequestID,
      MerchantRequestID: response.data.MerchantRequestID,
      message: 'STK Push sent successfully'
    };
    
  } catch (error) {
    console.error('STK Push error:', error.response?.data || error.message);
    throw new functions.https.HttpsError('internal', 'Payment initiation failed');
  }
});

// Payment callback handler
exports.mpesaCallback = functions.https.onRequest(async (req, res) => {
  const callbackData = req.body;
  
  try {
    // Find the payment request
    const query = await admin.firestore()
      .collection('mpesa_requests')
      .where('checkoutRequestID', '==', callbackData.Body.stkCallback.CheckoutRequestID)
      .limit(1)
      .get();
    
    if (!query.empty) {
      const doc = query.docs[0];
      const paymentData = doc.data();
      
      if (callbackData.Body.stkCallback.ResultCode === 0) {
        // Payment successful
        const item = callbackData.Body.stkCallback.CallbackMetadata.Item;
        
        await doc.ref.update({
          status: 'completed',
          mpesaReceipt: item.find(i => i.Name === 'MpesaReceiptNumber').Value,
          phoneNumber: item.find(i => i.Name === 'PhoneNumber').Value,
          amount: item.find(i => i.Name === 'Amount').Value,
          transactionDate: item.find(i => i.Name === 'TransactionDate').Value,
          completedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        
        // Update the main payment record
        // You'll need to link this with your payment system
        
        console.log('Payment successful:', paymentData.checkoutRequestID);
      } else {
        // Payment failed
        await doc.ref.update({
          status: 'failed',
          errorCode: callbackData.Body.stkCallback.ResultCode,
          errorMessage: callbackData.Body.stkCallback.ResultDesc,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        });
        
        console.log('Payment failed:', callbackData.Body.stkCallback.ResultDesc);
      }
    }
    
    res.status(200).send('Callback received');
  } catch (error) {
    console.error('Callback error:', error);
    res.status(500).send('Error processing callback');
  }
});

// Verify payment status
exports.verifyMpesaPayment = functions.https.onCall(async (data, context) => {
  if (!context.auth) {
    throw new functions.https.HttpsError('unauthenticated', 'User not authenticated');
  }
  
  const { checkoutRequestId } = data;
  
  try {
    const accessToken = await getMpesaAccessToken();
    
    const response = await axios.post(
      'https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query',
      {
        BusinessShortCode: MPESA_CONFIG.businessShortCode,
        Password: Buffer.from(
          `${MPESA_CONFIG.businessShortCode}${MPESA_CONFIG.passkey}${new Date().toISOString().replace(/[^0-9]/g, '').slice(0, -3)}`
        ).toString('base64'),
        Timestamp: new Date().toISOString().replace(/[^0-9]/g, '').slice(0, -3),
        CheckoutRequestID: checkoutRequestId
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        }
      }
    );
    
    return response.data;
  } catch (error) {
    console.error('Verification error:', error);
    throw new functions.https.HttpsError('internal', 'Payment verification failed');
  }
});
