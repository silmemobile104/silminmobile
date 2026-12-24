const mongoose = require('mongoose');

const ImportRequestSchema = new mongoose.Schema({
    type: {
        type: String,
        enum: ['phone', 'accessory'],
        required: true
    },
    branch: {
        type: String,
        required: true
    },
    companyId: {
        type: String,
        required: true
    },
    status: {
        type: String,
        enum: ['pending', 'importing', 'received', 'rejected'],
        default: 'pending'
    },
    statusUpdatedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        default: null
    },
    statusUpdatedAt: {
        type: Date,
        default: null
    },
    statusHistory: [{
        status: {
            type: String,
            enum: ['pending', 'importing', 'received', 'rejected', 'canceled']
        },
        updatedBy: {
            type: mongoose.Schema.Types.ObjectId,
            ref: 'User',
            default: null
        },
        updatedByName: {
            type: String,
            default: ''
        },
        updatedAt: {
            type: Date,
            default: Date.now
        }
    }],
    createdBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    files: [{
        type: String // Path to uploaded file
    }],
    details: {
        productName: String,
        quantity: Number,
        importDate: Date,
        billName: String, // (*** New: Bill Name ***)
        description: String,
        supplier: String,
        items: [{                 // (*** เพิ่ม: รองรับหลายสินค้าใน 1 บิล ***)
            productName: String,
            imei: String,
            quantity: Number,
            note: String
        }]
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
});

// Compound indexes for fast paginated filtering & status aggregation
ImportRequestSchema.index({ companyId: 1, type: 1, status: 1, createdAt: -1 });
ImportRequestSchema.index({ companyId: 1, type: 1, branch: 1, status: 1, createdAt: -1 });
ImportRequestSchema.index({ companyId: 1, type: 1, createdAt: -1 });

module.exports = mongoose.model('ImportRequest', ImportRequestSchema);
