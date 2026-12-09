const express = require('express');
const router = express.Router();
const { PassThrough } = require('stream');
const TimeEntry = require('../models/TimeEntry');
const Document = require('../models/Document');
const Setting = require('../models/Setting');
const { protect, requireRole } = require('../middleware/auth');
const onfact = require('../utils/onfact');
const Proposal = require('../models/Proposal');
const {
  buildInvoice,
  invoiceTotals,
  openInvoices,
  pdfDetails,
  belgianDate,
  nextInvoiceNumber,
  nextCreditNoteNumber,
  cleanReference,
  VAT_RATE,
} = require('../utils/invoiceData');
const { renderInvoicePdf, renderInvoiceBuffer, PAYMENT_TERM_DAYS } = require('../utils/invoicePdf');

router.use(protect, requireRole('admin'));

function safeFileName(client) {
  return client.name.replace(/[^\w-]+/g, '_');
}

// GET /api/invoices/open - what can still be invoiced, per client
router.get('/open', async (req, res) => {
  try {
    const invoices = await openInvoices();
    res.json(
      invoices.map((invoice) => ({
        ...invoice,
        client: {
          _id: invoice.client._id,
          name: invoice.client.name,
          vatNumber: invoice.client.vatNumber,
          vatExempt: invoice.client.vatExempt,
        },
        assignments: invoice.assignments.map((a) => ({ title: a.title, entries: a.entries.length, amount: a.amount })),
      }))
    );
  } catch (err) {
    res.status(500).json({ message: 'Could not load the time to invoice.', error: err.message });
  }
});

// The invoice date is the day it was created in Belgium; the due date follows from the payment term
function dueDate(createdAt) {
  const iso = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Brussels' }).format(createdAt);
  return new Date(new Date(`${iso}T00:00:00Z`).getTime() + PAYMENT_TERM_DAYS * 24 * 60 * 60 * 1000);
}

// GET /api/invoices/created - the invoices and credit notes made so far, newest first. `outstanding` is what the
// client still has to pay: not paid, not credited and not a credit note itself.
router.get('/created', async (req, res) => {
  try {
    const documents = await Document.find({ $or: [{ invoiceNumber: { $exists: true } }, { creditNoteNumber: { $exists: true } }] })
      .populate('client', 'name vatNumber vatExempt')
      .sort({ createdAt: -1, invoiceNumber: -1, creditNoteNumber: -1 });
    const entries = await TimeEntry.find({ invoiceNumber: { $in: documents.map((d) => d.invoiceNumber).filter(Boolean) } }).select(
      'invoiceNumber amount travelAmount'
    );
    res.json(
      documents.map((d) => ({
        _id: d._id,
        invoiceNumber: d.invoiceNumber,
        creditNoteNumber: d.creditNoteNumber,
        creditsInvoice: d.creditsInvoice,
        creditReason: d.creditReason,
        creditedBy: d.creditedBy,
        originalName: d.originalName,
        reference: d.reference,
        createdAt: d.createdAt,
        dueDate: dueDate(d.createdAt),
        paidAt: d.paidAt,
        outstanding: !d.paidAt && !d.creditedBy && !d.creditNoteNumber,
        client: d.client,
        // Invoices made from a proposal and credit notes carry their totals themselves
        ...(d.totalExclVat != null
          ? { totalExclVat: d.totalExclVat, vatAmount: d.vatAmount, totalInclVat: Math.round((d.totalExclVat + d.vatAmount) * 100) / 100 }
          : invoiceTotals(entries.filter((e) => e.invoiceNumber === d.invoiceNumber), d.client?.vatExempt)),
      }))
    );
  } catch (err) {
    res.status(500).json({ message: 'Could not load the invoices.', error: err.message });
  }
});

// POST /api/invoices/created/:id/credit { reason } - a credit note that cancels the whole invoice. Its time logs
// become open again, so they can be corrected and put on a new invoice; for an invoice made from a proposal, the
// proposal can be invoiced again and that new invoice takes over the time logs.
router.post('/created/:id/credit', async (req, res) => {
  let issued;
  let storedDocument;
  try {
    const original = await Document.findOne({ _id: req.params.id, invoiceNumber: { $exists: true } }).populate('client');
    if (!original) return res.status(404).json({ message: 'Invoice not found.' });
    if (original.creditedBy) return res.status(400).json({ message: `This invoice was already credited by ${original.creditedBy}.` });
    const reason = String(req.body.reason || '').trim().slice(0, 300);
    if (!reason) return res.status(400).json({ message: 'Give the reason for the credit note.' });
    const client = original.client;

    // The credit note shows what the invoice showed
    let invoice;
    if (original.totalExclVat != null) {
      const proposal = original.proposal ? await Proposal.findById(original.proposal) : null;
      invoice = {
        client,
        summary: proposal ? `Prestaties zoals beschreven in offerte ${proposal.number}` : `Factuur ${original.invoiceNumber}`,
        totalExclVat: original.totalExclVat,
        vatAmount: original.vatAmount,
        totalInclVat: Math.round((original.totalExclVat + original.vatAmount) * 100) / 100,
        vatRate: VAT_RATE,
      };
    } else {
      const entries = await TimeEntry.find({ invoiceNumber: original.invoiceNumber })
        .sort({ date: 1 })
        .populate('assignment', 'title')
        .populate('consultant', 'name');
      if (!entries.length) return res.status(400).json({ message: 'The time logs of this invoice cannot be found.' });
      invoice = buildInvoice(client, entries, 0);
    }
    const { year, iso, date } = belgianDate();
    const credit = {
      invoiceNumber: original.invoiceNumber,
      invoiceDate: original.createdAt,
      reason,
      paid: Boolean(original.paidAt),
    };
    await pdfDetails(invoice, { brand: original.brand, date }); // refuses a problem before a number is used

    issued = await nextCreditNoteNumber(year);
    const { number } = issued;
    const pdf = await renderInvoiceBuffer({
      ...(await pdfDetails(invoice, { brand: original.brand, number, date, reference: original.reference })),
      credit,
    });
    storedDocument = await Document.create({
      client: client._id,
      category: 'bill',
      originalName: `creditnota_${number}_${safeFileName(client)}.pdf`,
      storedFileName: `credit-note-${number}.pdf`,
      mimeType: 'application/pdf',
      size: pdf.length,
      uploadedBy: req.user._id,
      notes: `Credit note date ${iso}, cancels invoice ${original.invoiceNumber}`,
      creditNoteNumber: number,
      creditsInvoice: original.invoiceNumber,
      creditReason: reason,
      reference: original.reference,
      brand: original.brand,
      totalExclVat: -invoice.totalExclVat,
      vatAmount: -invoice.vatAmount,
      pdf,
    });
    // Only one credit note per invoice, even when two arrive at once
    const marked = await Document.updateOne(
      { _id: original._id, creditedBy: { $exists: false } },
      // Its time logs leave it, so it keeps its own totals from now on
      { $set: { creditedBy: number, totalExclVat: invoice.totalExclVat, vatAmount: invoice.vatAmount } }
    );
    if (!marked.modifiedCount) throw new Error('This invoice was credited in the meantime.');

    let entriesReleased = 0;
    if (original.proposal) {
      await Proposal.updateOne(
        { _id: original.proposal, invoiceNumber: original.invoiceNumber },
        { $unset: { invoiceNumber: 1 }, $set: { replacesInvoice: original.invoiceNumber } }
      );
    } else {
      const { modifiedCount } = await TimeEntry.updateMany(
        { invoiceNumber: original.invoiceNumber },
        { $set: { invoiced: false }, $unset: { invoiceNumber: 1, invoiceDocument: 1 } }
      );
      entriesReleased = modifiedCount;
    }
    res.json({
      creditNoteNumber: number,
      entriesReleased,
      document: { _id: storedDocument._id, originalName: storedDocument.originalName },
    });
  } catch (err) {
    if (storedDocument) await Document.deleteOne({ _id: storedDocument._id }).catch(() => {});
    if (issued) {
      await Setting.updateOne({ key: issued.key, sequence: issued.sequence }, { $inc: { sequence: -1 } }).catch(() => {});
    }
    if (err instanceof onfact.OnFactError) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not create the credit note.', error: err.message });
  }
});

// PUT /api/invoices/created/:id/paid { paidAt: 'yyyy-mm-dd' | null } - marks an invoice as paid on that day, or open again
router.put('/created/:id/paid', async (req, res) => {
  try {
    const { paidAt } = req.body;
    let value = null;
    if (paidAt !== null) {
      value = /^\d{4}-\d{2}-\d{2}$/.test(String(paidAt)) ? new Date(`${paidAt}T00:00:00Z`) : null;
      if (!value || Number.isNaN(value.getTime())) return res.status(400).json({ message: 'Enter the payment date as yyyy-mm-dd.' });
      if (value > new Date()) return res.status(400).json({ message: 'The payment date cannot be in the future.' });
    }
    const doc = await Document.findOneAndUpdate(
      { _id: req.params.id, invoiceNumber: { $exists: true } },
      { $set: { paidAt: value } },
      { new: true }
    );
    if (!doc) return res.status(404).json({ message: 'Invoice not found.' });
    res.json({ invoiceNumber: doc.invoiceNumber, paidAt: doc.paidAt });
  } catch (err) {
    res.status(500).json({ message: 'Could not save the payment.', error: err.message });
  }
});

// GET /api/invoices/:clientId/pdf?brand=bespreek|catalista - a concept without a number; changes nothing
router.get('/:clientId/pdf', async (req, res) => {
  try {
    const [invoice] = await openInvoices({ client: req.params.clientId });
    if (!invoice) return res.status(404).json({ message: 'Nothing left to invoice for this client.' });
    const details = await pdfDetails(invoice, { brand: req.query.brand, date: belgianDate().date });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="factuur-concept_${safeFileName(invoice.client)}.pdf"`);
    const stream = new PassThrough();
    stream.pipe(res);
    renderInvoicePdf(details, stream);
  } catch (err) {
    if (err instanceof onfact.OnFactError) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not create the PDF.', error: err.message });
  }
});

// POST /api/invoices/:clientId/create { brand, entries } - gives the invoice the next number, stores the PDF with the
// client's invoices and marks exactly the entries on it as invoiced. `entries` is the count the user confirmed.
router.post('/:clientId/create', async (req, res) => {
  let issued;
  let storedDocument;
  try {
    const [invoice] = await openInvoices({ client: req.params.clientId });
    if (!invoice) return res.status(404).json({ message: 'Nothing left to invoice for this client.' });
    if (Number(req.body.entries) !== invoice.entries) {
      return res.status(409).json({ message: 'The time of this client has changed. Check the new numbers and try again.' });
    }
    const { client } = invoice;
    const { year, iso, date } = belgianDate();
    await pdfDetails(invoice, { brand: req.body.brand, date }); // refuses a problem before a number is used

    issued = await nextInvoiceNumber(year);
    const { number } = issued;
    const reference = cleanReference(req.body.reference);
    const pdf = await renderInvoiceBuffer(await pdfDetails(invoice, { brand: req.body.brand, number, date, reference }));
    storedDocument = await Document.create({
      client: client._id,
      category: 'bill',
      originalName: `factuur_${number}_${safeFileName(client)}.pdf`,
      storedFileName: `invoice-${number}.pdf`,
      mimeType: 'application/pdf',
      size: pdf.length,
      uploadedBy: req.user._id,
      notes: `Invoice date ${iso}`,
      invoiceNumber: number,
      reference,
      brand: req.body.brand === 'catalista' ? 'catalista' : 'bespreek',
      pdf,
    });

    const entries = invoice.assignments.flatMap((a) => a.entries);
    const { modifiedCount } = await TimeEntry.updateMany(
      { _id: { $in: entries.map((e) => e._id) }, invoiced: { $ne: true } },
      { $set: { invoiced: true, invoiceDocument: storedDocument._id, invoiceNumber: number } }
    );
    res.json({
      invoiceNumber: number,
      entriesInvoiced: modifiedCount,
      document: { _id: storedDocument._id, originalName: storedDocument.originalName },
    });
  } catch (err) {
    // Nothing was marked, so no invoice may stay behind, and an unused last number goes back so the series has no gap
    if (storedDocument) await Document.deleteOne({ _id: storedDocument._id }).catch(() => {});
    if (issued) {
      await Setting.updateOne({ key: issued.key, sequence: issued.sequence }, { $inc: { sequence: -1 } }).catch(() => {});
    }
    if (err instanceof onfact.OnFactError) return res.status(400).json({ message: err.message });
    res.status(500).json({ message: 'Could not create this invoice.', error: err.message });
  }
});

module.exports = router;
