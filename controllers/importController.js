const ImportRequest = require('../models/importRequest');
const ActivityLog = require('../models/activityLog');
const { logActivity } = require('../utils/logger'); // Activity Log
const ProductCatalog = require('../models/productCatalog');
const xlsx = require('xlsx');

const upsertProductCatalogNames = async (names = []) => {
    const uniqueNames = [...new Set(
        (names || [])
            .map(n => (n || '').trim())
            .filter(Boolean)
    )];

    if (uniqueNames.length === 0) return;

    await Promise.all(uniqueNames.map(name =>
        ProductCatalog.updateOne(
            { name },
            { $setOnInsert: { name } },
            { upsert: true }
        )
    ));
};

// @desc    Create new import request (Phone or Accessory)
exports.createImport = async (req, res) => {
    try {
        const { type, details } = req.body;
        console.log('DEBUG: Received Create Import:', { type, detailsRaw: details }); // (*** DEBUG ***)

        const files = req.files ? req.files.map(file => file.path) : [];
        let parsedDetails = {};
        if (details) {
            try {
                parsedDetails = JSON.parse(details);
                console.log('DEBUG: Parsed Details:', JSON.stringify(parsedDetails, null, 2));

                // (*** Robustness Fix: Ensure items are structured correctly ***)
                if (parsedDetails.items && Array.isArray(parsedDetails.items)) {
                    const seenImeis = new Set();
                    for (const item of parsedDetails.items) {
                        const imei = String(item.imei || item.IMEI || item.serial || '').trim();
                        if (imei) {
                            if (seenImeis.has(imei)) {
                                return res.status(400).json({ message: `พบ IMEI ซ้ำในรายการ: ${imei}` });
                            }
                            seenImeis.add(imei);
                        }
                    }

                    parsedDetails.items = parsedDetails.items.map(item => ({
                        productName: item.productName || item.name || 'Unknown Item',
                        imei: item.imei || item.IMEI || item.serial || '',
                        quantity: Number(item.quantity || item.qty || 1),
                        note: item.note || item.desc || ''
                    }));
                }

            } catch (e) {
                console.error('DEBUG: Parse Error:', e);
                parsedDetails = details;
            }
        } else {
            // Construct details from individual body fields (for Accessory)
            parsedDetails = {
                productName: req.body.name,
                quantity: req.body.quantity,
                importDate: req.body.importDate,
                description: req.body.description // (*** เพิ่ม: Description for Accessory ***)
            };
        }

        // (*** เพิ่ม: รับ description และ supplier สำหรับ Phone Import ***)
        if (type === 'phone') {
            if (req.body.description) parsedDetails.description = req.body.description;
            if (req.body.supplier) parsedDetails.supplier = req.body.supplier; // (*** Fix: Save Supplier ***)
        }

        if (parsedDetails.items && Array.isArray(parsedDetails.items)) {
            await upsertProductCatalogNames(parsedDetails.items.map(i => i.productName));
        }

        const newImport = new ImportRequest({
            type,
            branch: req.user.branch || req.user.department,
            companyId: req.user.companyId,
            createdBy: req.user._id,
            files: files,
            details: parsedDetails
        });

        await newImport.save();
        const importTypeName = type === 'phone' ? 'โทรศัพท์' : 'อุปกรณ์';
        await logActivity(req, 'CREATE', 'Import', `นำเข้าสินค้า (${importTypeName}) สาขา: ${newImport.branch}`, { id: newImport._id, type, branch: newImport.branch });
        res.status(201).json(newImport);
    } catch (error) {
        console.error('Create Import Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

// @desc    Get product catalog
exports.getProductCatalog = async (req, res) => {
    try {
        const items = await ProductCatalog.find({}, { name: 1 }).sort({ name: 1 });
        res.status(200).json({ success: true, data: items });
    } catch (error) {
        console.error('Get Product Catalog Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

// @desc    Get import requests (with Pagination & Search)
exports.getImports = async (req, res) => {
    try {
        const isStock = (req.user.department || '').includes('Store') ||
            (req.user.department || '').includes('Stock') ||
            (req.user.department || '').includes('สต๊อก');

        // Base filter (all filters except status) used for both data query and status badge counts
        const baseQuery = { companyId: req.user.companyId };

        // 1. Filters
        if (req.query.type) {
            if (req.query.type === 'accessory' || req.query.type === 'accessories') {
                baseQuery.type = { $in: ['accessory', 'accessories'] };
            } else {
                baseQuery.type = req.query.type;
            }
        }
        if (req.query.branch && req.query.branch !== 'all') {
            baseQuery.branch = req.query.branch;
        }

        // 2. Date Filter (Asia/Bangkok +07:00)
        if (req.query.startDate || req.query.endDate) {
            const parseBangkokDateBoundary = (dateStr, isEnd) => {
                const trimmed = String(dateStr || '').trim();
                if (!trimmed) return null;
                if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
                    return new Date(`${trimmed}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+07:00`);
                }
                const d = new Date(trimmed);
                if (isNaN(d.getTime())) return null;
                if (isEnd) d.setHours(23, 59, 59, 999);
                else d.setHours(0, 0, 0, 0);
                return d;
            };

            const start = parseBangkokDateBoundary(req.query.startDate, false);
            const end = parseBangkokDateBoundary(req.query.endDate, true);
            if (start || end) {
                baseQuery.createdAt = {};
                if (start) baseQuery.createdAt.$gte = start;
                if (end) baseQuery.createdAt.$lte = end;
            }
        }

        // 3. Role-based access
        if (req.user.role === 'staff' && !isStock) {
            baseQuery.$or = [
                { branch: req.user.branch },
                { createdBy: req.user._id }
            ];
        }

        // Build query with status filter
        const requestedStatus = req.query.status && req.query.status !== 'all' ? req.query.status : 'all';
        const query = { ...baseQuery };
        if (requestedStatus !== 'all') {
            if (requestedStatus === 'rejected') {
                query.status = { $in: ['rejected', 'canceled'] };
            } else {
                query.status = requestedStatus;
            }
        }

        // 4. Pagination
        const page = Math.max(1, parseInt(req.query.page, 10) || 1);
        const limit = Math.max(1, parseInt(req.query.limit, 10) || 20); // Default 20
        const startIndex = (page - 1) * limit;

        // Run paginated lean query & status aggregation in parallel
        const [imports, statusAgg] = await Promise.all([
            ImportRequest.find(query)
                .populate('createdBy', 'name')
                .populate('statusUpdatedBy', 'name username')
                .populate('statusHistory.updatedBy', 'name username')
                .sort({ createdAt: -1 })
                .skip(startIndex)
                .limit(limit)
                .lean(),
            ImportRequest.aggregate([
                { $match: baseQuery },
                {
                    $group: {
                        _id: { $ifNull: ['$status', 'pending'] },
                        count: { $sum: 1 }
                    }
                }
            ])
        ]);

        // Optional fallback from ActivityLog for historical records (only for current page items lacking statusHistory)
        if (req.query.includeStatusHistory === 'true' && imports.length > 0) {
            const needFallbackIds = imports
                .filter(it => !Array.isArray(it.statusHistory) || it.statusHistory.length === 0)
                .map(it => String(it._id));

            if (needFallbackIds.length > 0) {
                try {
                    const logs = await ActivityLog.find({
                        module: 'Import',
                        action: 'UPDATE',
                        'details.id': { $in: needFallbackIds },
                        'details.status': { $exists: true }
                    })
                        .populate('user', 'name username')
                        .sort({ createdAt: 1 })
                        .lean();

                    const logsByImportId = new Map();
                    for (const log of logs) {
                        const impId = String(log.details?.id || '');
                        if (!impId) continue;
                        if (!logsByImportId.has(impId)) logsByImportId.set(impId, []);
                        logsByImportId.get(impId).push({
                            status: log.details.status,
                            updatedBy: log.user || null,
                            updatedByName: log.user?.name || log.user?.username || '',
                            updatedAt: log.createdAt
                        });
                    }

                    for (const imp of imports) {
                        const existing = Array.isArray(imp.statusHistory) ? imp.statusHistory : [];
                        if (existing.length === 0) {
                            const fallbackHistory = logsByImportId.get(String(imp._id)) || [];
                            imp.statusHistory = fallbackHistory;
                            if (fallbackHistory.length > 0 && !imp.statusUpdatedBy) {
                                const latest = fallbackHistory[fallbackHistory.length - 1];
                                imp.statusUpdatedBy = latest.updatedBy || (latest.updatedByName ? { name: latest.updatedByName } : null);
                                imp.statusUpdatedAt = latest.updatedAt || null;
                            }
                        }
                    }
                } catch (logErr) {
                    console.error('Import status history fallback error:', logErr.message);
                }
            }
        }

        const statusCounts = {
            all: 0,
            pending: 0,
            importing: 0,
            received: 0,
            rejected: 0
        };

        for (const row of statusAgg) {
            const key = row._id || 'pending';
            const c = row.count || 0;
            statusCounts.all += c;
            if (key === 'canceled' || key === 'rejected') {
                statusCounts.rejected += c;
            } else if (statusCounts[key] !== undefined) {
                statusCounts[key] += c;
            }
        }

        let total;
        if (requestedStatus === 'all') {
            total = statusCounts.all;
        } else if (statusCounts[requestedStatus] !== undefined) {
            total = statusCounts[requestedStatus];
        } else {
            total = await ImportRequest.countDocuments(query);
        }

        res.status(200).json({
            success: true,
            count: imports.length,
            total,
            page,
            totalPages: Math.ceil(total / limit),
            statusCounts,
            data: imports
        });

    } catch (error) {
        console.error('Get Imports Error:', error);
        res.status(500).json({ message: 'Server Error' });
    }
};

// @desc    Export single import request to Excel
// @route   GET /api/imports/:id/export
exports.exportImportToExcel = async (req, res) => {
    try {
        const xlsxStyle = require('xlsx-js-style');

        const importRequest = await ImportRequest.findById(req.params.id)
            .populate('createdBy', 'name');

        if (!importRequest) {
            return res.status(404).json({ message: 'Import request not found' });
        }

        const details = importRequest.details || {};
        const items = Array.isArray(details.items) && details.items.length > 0
            ? details.items
            : [{
                productName: details.productName || '',
                imei: '',
                quantity: details.quantity || 0,
                note: ''
            }];

        // Prepare Excel data
        const headerRows = [
            ['รายงานการนำเข้าสินค้า'],
            [''],
            ['ข้อมูลบิล'],
            ['ประเภท', importRequest.type || ''],
            ['สาขา', importRequest.branch || ''],
            ['วันที่แจ้ง', importRequest.createdAt ? new Date(importRequest.createdAt).toLocaleDateString('th-TH') : ''],
            ['ผู้แจ้ง', importRequest.createdBy?.name || ''],
            ['Supplier', details.supplier || ''],
            ['รายละเอียด/หมายเหตุ', details.description || ''],
            [''],
            ['รายการสินค้า'],
            ['ลำดับ', 'ชื่อสินค้า', 'IMEI', 'จำนวน', 'หมายเหตุ']
        ];

        const itemRows = items.map((item, index) => [
            index + 1,
            item.productName || '',
            item.imei || '',
            item.quantity || 0,
            item.note || ''
        ]);

        const allRows = [...headerRows, ...itemRows];

        // Create worksheet
        const ws = xlsxStyle.utils.aoa_to_sheet(allRows);

        // Set column widths
        ws['!cols'] = [
            { wch: 8 },   // ลำดับ
            { wch: 30 },  // ชื่อสินค้า
            { wch: 20 },  // IMEI
            { wch: 10 },  // จำนวน
            { wch: 30 }   // หมายเหตุ
        ];

        // Apply "Angsana New" font to all cells
        const defaultFont = { name: 'Angsana New', sz: 14 };
        const boldFont = { name: 'Angsana New', sz: 14, bold: true };
        const titleFont = { name: 'Angsana New', sz: 18, bold: true };

        // Title row (row 0)
        const titleRowIndex = 0;
        // Info label rows (rows 2-8): column A is bold
        const infoLabelRows = [2, 3, 4, 5, 6, 7, 8];
        // Table header row (row 11)
        const tableHeaderRowIndex = 11;

        const range = xlsxStyle.utils.decode_range(ws['!ref']);
        for (let R = range.s.r; R <= range.e.r; R++) {
            for (let C = range.s.c; C <= range.e.c; C++) {
                const cellRef = xlsxStyle.utils.encode_cell({ r: R, c: C });
                if (!ws[cellRef]) continue;

                let font = { ...defaultFont };
                if (R === titleRowIndex) {
                    font = { ...titleFont };
                } else if (R === tableHeaderRowIndex) {
                    font = { ...boldFont };
                } else if (infoLabelRows.includes(R) && C === 0) {
                    font = { ...boldFont };
                } else if (R === 2 || R === 10) {
                    // "ข้อมูลบิล" and "รายการสินค้า" section headers
                    font = { ...boldFont, sz: 16 };
                }

                ws[cellRef].s = {
                    ...(ws[cellRef].s || {}),
                    font: font
                };
            }
        }

        // Create workbook
        const wb = xlsxStyle.utils.book_new();
        xlsxStyle.utils.book_append_sheet(wb, ws, 'Import Report');

        // Generate buffer
        const buffer = xlsxStyle.write(wb, { type: 'buffer', bookType: 'xlsx' });

        // Set filename
        const billName = details.billName || importRequest._id;
        const fileName = `Import_Report_${billName}.xlsx`;

        // Send response
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
        res.status(200).send(buffer);
    } catch (error) {
        console.error('Export Import to Excel Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

// @desc    Update status (for Stock/Admin)
exports.updateImportStatus = async (req, res) => {
    try {
        const { status } = req.body;
        const importRequest = await ImportRequest.findById(req.params.id);

        if (!importRequest) {
            return res.status(404).json({ message: 'Request not found' });
        }

        const now = new Date();
        const updaterId = req.user._id || req.user.id || null;
        const updaterName = req.user.name || req.user.username || '';

        importRequest.status = status;
        importRequest.statusUpdatedBy = updaterId;
        importRequest.statusUpdatedAt = now;
        if (!Array.isArray(importRequest.statusHistory)) {
            importRequest.statusHistory = [];
        }
        importRequest.statusHistory.push({
            status,
            updatedBy: updaterId,
            updatedByName: updaterName,
            updatedAt: now
        });

        await importRequest.save();
        await importRequest.populate([
            { path: 'statusUpdatedBy', select: 'name username' },
            { path: 'statusHistory.updatedBy', select: 'name username' }
        ]);
        await logActivity(req, 'UPDATE', 'Import', `อัปเดตสถานะนำเข้าเป็น "${status}"`, { id: req.params.id, status });
        res.status(200).json(importRequest);
    } catch (error) {
        console.error('Update Import Status Error:', error);
        res.status(500).json({ message: 'Server Error' });
    }
};


// @desc    Delete import request
exports.deleteImport = async (req, res) => {
    try {
        // console.log(`DEBUG: Attempting to delete import: ${req.params.id} by user: ${req.user.username} (${req.user.role})`);
        const importRequest = await ImportRequest.findById(req.params.id);

        if (!importRequest) {
            return res.status(404).json({ message: 'Request not found' });
        }

        // Check permissions: Staff can only delete their own branch's requests UNLESS they are Stock department
        const dept = (req.user.department || '').toLowerCase();
        const isStock = dept.includes('store') ||
            dept.includes('stock') ||
            dept.includes('สต๊อก');

        if (req.user.role === 'staff' && !isStock) {
            if (importRequest.branch !== req.user.branch) {
                return res.status(403).json({ message: 'คุณไม่มีสิทธิ์ลบรายการของสาขาอื่น' });
            }
        }

        await importRequest.deleteOne();
        await logActivity(req, 'DELETE', 'Import', `ลบรายการนำเข้า (${importRequest.type}) สาขา: ${importRequest.branch}`, { id: req.params.id, type: importRequest.type });
        res.status(200).json({ message: 'Import request removed' });
    } catch (error) {
        console.error('Delete Import Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};
// @desc    Update import request (Append files & update details)
exports.updateImport = async (req, res) => {
    try {
        const importRequest = await ImportRequest.findById(req.params.id);

        if (!importRequest) {
            return res.status(404).json({ message: 'Request not found' });
        }

        // Check permissions: Staff can only update their own branch's requests UNLESS they are Stock department
        const dept = (req.user.department || '').toLowerCase();
        const isStock = dept.includes('store') ||
            dept.includes('stock') ||
            dept.includes('สต๊อก');

        if (req.user.role === 'staff' && !isStock) {
            if (importRequest.branch !== req.user.branch) {
                return res.status(403).json({ message: 'คุณไม่มีสิทธิ์แก้ไขรายการของสาขาอื่น' });
            }
        }

        const { type, details, supplier, description } = req.body;

        // 1. Append newly uploaded files if any
        if (req.files && req.files.length > 0) {
            const newFiles = req.files.map(file => file.path);
            importRequest.files = [...(importRequest.files || []), ...newFiles];
            console.log(`DEBUG: Appended ${newFiles.length} new files to import request ${req.params.id}. Total files: ${importRequest.files.length}`);
        } else {
            console.log(`DEBUG: Updating import ${req.params.id}. Keeping existing files unchanged. Existing: ${importRequest.files ? importRequest.files.length : 0}`);
        }

        // 2. Handle Details
        let parsedDetails = {};
        if (details) {
            try {
                parsedDetails = JSON.parse(details);
                // Ensure items are structured correctly if present
                if (parsedDetails.items && Array.isArray(parsedDetails.items)) {
                    const seenImeis = new Set();
                    for (const item of parsedDetails.items) {
                        const imei = String(item.imei || item.IMEI || item.serial || '').trim();
                        if (imei) {
                            if (seenImeis.has(imei)) {
                                return res.status(400).json({ message: `พบ IMEI ซ้ำในรายการ: ${imei}` });
                            }
                            seenImeis.add(imei);
                        }
                    }

                    parsedDetails.items = parsedDetails.items.map(item => ({
                        productName: item.productName || item.name || 'Unknown Item',
                        imei: item.imei || item.IMEI || item.serial || '',
                        quantity: Number(item.quantity || item.qty || 1),
                        note: item.note || item.desc || ''
                    }));
                }
            } catch (e) {
                console.error('DEBUG: Update Parse Error:', e);
                parsedDetails = details;
            }
        } else {
            // Accessory fallback or direct fields
            parsedDetails = {
                productName: req.body.name || importRequest.details.productName,
                quantity: req.body.quantity || importRequest.details.quantity,
                importDate: req.body.importDate || importRequest.details.importDate,
                description: description || req.body.description || importRequest.details.description
            };
        }

        // Phone specific updates
        if (importRequest.type === 'phone' || type === 'phone') {
            if (description) parsedDetails.description = description;
            if (supplier) parsedDetails.supplier = supplier;
        }

        // Update the document
        importRequest.details = { ...importRequest.details, ...parsedDetails };

        // Mark details as modified for Mongoose if nested
        importRequest.markModified('details');

        await importRequest.save();
        await logActivity(req, 'UPDATE', 'Import', `แก้ไขรายการนำเข้า (${importRequest.type})`, { id: req.params.id, type: importRequest.type });
        res.status(200).json(importRequest);
    } catch (error) {
        console.error('Update Import Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

// @desc    Get single import request by ID
// @route   GET /api/imports/:id
exports.getImportById = async (req, res) => {
    try {
        const importRequest = await ImportRequest.findById(req.params.id)
            .populate('createdBy', 'name')
            .populate('statusUpdatedBy', 'name username')
            .populate('statusHistory.updatedBy', 'name username');

        if (!importRequest) {
            return res.status(404).json({ message: 'Request not found' });
        }

        // Verify company ownership
        if (importRequest.companyId !== req.user.companyId) {
            return res.status(403).json({ message: 'คุณไม่มีสิทธิ์เข้าถึงรายการนี้' });
        }

        res.status(200).json(importRequest);
    } catch (error) {
        console.error('Get Import By ID Error:', error);
        res.status(500).json({ message: 'Server Error', error: error.message });
    }
};

