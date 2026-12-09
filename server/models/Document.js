const mongoose = require('mongoose');

const documentSchema = new mongoose.Schema(
  {
    client: { type: mongoose.Schema.Types.ObjectId, ref: 'Client', required: true },
    assignment: { type: mongoose.Schema.Types.ObjectId, ref: 'Assignment', default: null },
    category: { type: String, enum: ['document', 'bill', 'proposal'], default: 'document' }, // bill = invoice
    originalName: { type: String, required: true },
    storedFileName: { type: String, required: true }, // name on disk
    mimeType: { type: String },
    size: { type: Number }, // bytes
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    notes: { type: String, trim: true },
    // A created invoice: its number, and the PDF itself so the record does not depend on the server's disk
    invoiceNumber: { type: String },
    pdf: { type: Buffer, select: false },
    paidAt: { type: Date, default: null }, // set by hand on the Invoices tab
    // Only for an invoice made from a proposal, which has no time logs to compute its totals from
    totalExclVat: { type: Number },
    vatAmount: { type: Number },
    proposal: { type: mongoose.Schema.Types.ObjectId, ref: 'Proposal' },
    reference: { type: String, trim: true }, // the client's reference on an invoice, e.g. a purchase order number
    brand: { type: String, enum: ['bespreek', 'catalista'] }, // how a created invoice or credit note is presented
    // A credit note cancels one invoice in full; its totals are stored negative
    creditNoteNumber: { type: String },
    creditsInvoice: { type: String }, // on the credit note: the invoice number it cancels
    creditReason: { type: String, trim: true },
    creditedBy: { type: String }, // on the invoice: the credit note that cancels it
  },
  { timestamps: true }
);

documentSchema.index({ client: 1 });
documentSchema.index({ assignment: 1 });
documentSchema.index({ invoiceNumber: 1 }, { unique: true, sparse: true });
documentSchema.index({ creditNoteNumber: 1 }, { unique: true, sparse: true });

module.exports = mongoose.model('Document', documentSchema);
