const Razorpay = require('razorpay');
const crypto = require('crypto');


const razorpay = new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
});

// Create a new order. `notes` are stored on the order by Razorpay and can be read back later.
const createOrder = async (amount, currency = 'INR', notes) => {
    try {
        const options = {
            amount: amount ,
            currency,
            payment_capture: 1,
            receipt: `receipt_${Date.now()}`,
            ...(notes ? { notes } : {})
        };

        const order = await razorpay.orders.create(options);
        return order;
    } catch (error) {
        console.error('Error creating Razorpay order:', error);
        throw new Error('Failed to create payment order');
    }
};

// Verify payment signature
const verifyPayment = (orderId, paymentId, signature) => {
    try {
        const generatedSignature = crypto
            .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
            .update(`${orderId}|${paymentId}`)
            .digest('hex');

        console.log("Signature",generatedSignature)
        return generatedSignature === signature;
    } catch (error) {
        console.error('Error verifying payment:', error);
        return false;
    }
};

// Read an order / payment back from Razorpay (used to check what was actually paid)
const fetchOrder = (orderId) => razorpay.orders.fetch(orderId);
const fetchPayment = (paymentId) => razorpay.payments.fetch(paymentId);

module.exports = {
    createOrder,
    verifyPayment,
    fetchOrder,
    fetchPayment
};