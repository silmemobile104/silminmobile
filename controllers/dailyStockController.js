const DailyStock = require('../models/dailyStock');
const fs = require('fs');
const csv = require('csv-parser');
const xlsx = require('xlsx');
const { logActivity } = require('../utils/logger'); // assuming this exists based on history
const { uploadUrlToDrive, uploadBufferToDrive } = require('../utils/googleDrive');

// 1. นำเข้าสต็อกรายวันจากไฟล์ CSV / XLSX
exports.importDailyStock = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ message: 'กรุณาอัปโหลดไฟล์ (.csv หรือ .xlsx)' });
        }

        const filePath = req.file.path;
        const fileExtension = req.file.originalname.split('.').pop().toLowerCase();
        let rawData = [];

        if (fileExtension === 'csv') {
            await new Promise((resolve, reject) => {
                const stream = fs.createReadStream(filePath)
                    .pipe(csv())
                    .on('data', (data) => rawData.push(data))
                    .on('end', resolve)
                    .on('error', reject);
            });
        } else if (fileExtension === 'xlsx') {
            const workbook = xlsx.readFile(filePath);
            const sheetName = workbook.SheetNames[0];
            const sheet = workbook.Sheets[sheetName];
            rawData = xlsx.utils.sheet_to_json(sheet);
        } else {
            // ลบไฟล์ที่ไม่รองรับ
            fs.unlinkSync(filePath);
            return res.status(400).json({ message: 'รองรับเฉพาะไฟล์ .csv หรือ .xlsx' });
        }

        // แปลงข้อมูลและบันทึกลง Database
        const stockItems = rawData.map(row => {
            // สแกนหา key ตามคอลัมน์ (เพื่อป้องกันช่องว่างหรือปัญหาตัวอักษร)
            const getCol = (keyName) => {
                const foundKey = Object.keys(row).find(k => k.trim() === keyName);
                return row[foundKey];
            };

            return {
                productCode: String(getCol('รหัสสินค้า') || getCol('IMEI') || '').trim(),
                productName: String(getCol('ชื่อสินค้า') || '').trim(),
                unit: String(getCol('หน่วยนับ') || 'เครื่อง').trim(),
                lot: String(getCol('ลอท') || '').trim(),
                branch: String(getCol('ที่เก็บ') || getCol('branch') || '').trim(),
                expectedQuantity: parseFloat(getCol('จำนวน')) || 1,
                status: 'pending'
            };
        }).filter(item => item.productCode && item.branch); // ต้องมีรหัสและสาขา

        if (stockItems.length === 0) {
            fs.unlinkSync(filePath);
            return res.status(400).json({ message: 'ไม่พบข้อมูลที่ถูกต้องในไฟล์ (ตรวจสอบชื่อคอลัมน์)' });
        }

        // บันทึกเข้า DB ทีละหลายรายการ
        await DailyStock.insertMany(stockItems);

        // ลบไฟล์ทิ้งหลังจากนำเข้าเรียบร้อยเพื่อประหยัดพื้นที่เซิร์ฟเวอร์
        fs.unlinkSync(filePath);

        // Log
        if (typeof logActivity === 'function') {
            logActivity(req.user.id, 'IMPORT_DAILY_STOCK', `นำเข้าสต็อกรายวันจำนวน ${stockItems.length} รายการ`, 'DailyStock');
        }

        res.status(201).json({
            message: 'นำเข้าข้อมูลสต็อกสำเร็จ',
            count: stockItems.length
        });

    } catch (error) {
        console.error('Import Daily Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการนำเข้าข้อมูลสต็อก' });
    }
};

// 1.1 นำเข้าสต็อกรายวันแบบแมนนวล (กรอกข้อมูลทีละช่อง รองรับทั้ง 1 รายการ และหลายรายการ)
exports.createManualDailyStock = async (req, res) => {
    try {
        const rawItems = Array.isArray(req.body.items) && req.body.items.length > 0
            ? req.body.items
            : [req.body];

        const stockItems = [];
        for (let i = 0; i < rawItems.length; i++) {
            const row = rawItems[i] || {};
            const productCode = String(row.productCode || '').trim();
            const rawProductName = String(row.productName || '').trim();
            const isSG = row.isSG === true || row.isSG === 'true';
            const productName = isSG && rawProductName
                ? (/\(\s*SG\s*\)$/i.test(rawProductName)
                    ? rawProductName.replace(/\s*\(\s*SG\s*\)$/i, ' (SG)')
                    : `${rawProductName} (SG)`)
                : rawProductName;
            const unit = String(row.unit || 'เครื่อง').trim() || 'เครื่อง';
            const lot = String(row.lot || '').trim();
            const branch = String(row.branch || '').trim();
            const expectedQuantity = parseFloat(row.expectedQuantity) || 1;

            if (!productCode || !productName || !branch) {
                return res.status(400).json({
                    message: `กรุณากรอก รหัสสินค้า, ชื่อสินค้า และ ที่เก็บ(สาขา) ให้ครบถ้วน (รายการที่ ${i + 1})`
                });
            }

            stockItems.push({
                productCode,
                productName,
                unit,
                lot,
                branch,
                expectedQuantity,
                status: 'pending',
                verificationStatus: 'waiting'
            });
        }

        if (stockItems.length === 0) {
            return res.status(400).json({ message: 'กรุณาระบุข้อมูลสินค้าอย่างน้อย 1 รายการ' });
        }

        const created = await DailyStock.insertMany(stockItems);

        if (typeof logActivity === 'function') {
            logActivity(
                req.user.id || req.user._id,
                'MANUAL_IMPORT_DAILY_STOCK',
                `นำเข้าสต็อกแบบแมนนวลจำนวน ${created.length} รายการ`,
                'DailyStock'
            );
        }

        res.status(201).json({
            message: `นำเข้าข้อมูลสต็อกแบบแมนนวลสำเร็จ ${created.length} รายการ`,
            count: created.length,
            data: created
        });
    } catch (error) {
        console.error('Create Manual Daily Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการบันทึกข้อมูลสต็อกแบบแมนนวล' });
    }
};

// 2. ดึงรายการสต็อกเฉพาะสาขาของพนักงาน
exports.getMyBranchStock = async (req, res) => {
    try {
        let branch = req.user.branch;
        const userDept = (req.user.department || '').toLowerCase();
        const isTech = userDept.includes('เทคนิค') || userDept.includes('tech');
        const isMarketing = userDept.includes('การตลาด') || userDept.includes('marketing');

        if (isTech) {
            branch = 'สำนักงานใหญ่';
        } else if (isMarketing) {
            branch = 'การตลาด';
        }

        if (!branch) {
            return res.status(400).json({ message: 'ไม่พบข้อมูลสาขาของพนักงาน' });
        }

        // เอาวันที่เริ่มต้น และสิ้นสุดของวันนี้ (เช็ครายวัน)
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        const stocks = await DailyStock.find({
            branch: branch,
            date: { $gte: startOfDay, $lte: endOfDay }
        }).populate('checkedBy', 'username fullname role');

        res.status(200).json(stocks);
    } catch (error) {
        console.error('Get My Branch Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการดึงข้อมูลสต็อกของสาขา' });
    }
};

// 3. สแกนตรวจสอบสต็อก (อัปเดตสถานะ + แนบรูป)
exports.scanStock = async (req, res) => {
    try {
        const { productCode, note } = req.body;
        let branch = req.user.branch;
        const userDept = (req.user.department || '').toLowerCase();
        const isTech = userDept.includes('เทคนิค') || userDept.includes('tech');
        const isMarketing = userDept.includes('การตลาด') || userDept.includes('marketing');

        if (isTech) {
            branch = 'สำนักงานใหญ่';
        } else if (isMarketing) {
            branch = 'การตลาด';
        }

        if (!productCode) {
            return res.status(400).json({ message: 'กรุณาระบุรหัสสินค้า (Product Code)' });
        }

        // อัปโหลดรูปภาพไปยัง Google Drive ผ่าน Memory Buffer โดยตรง
        let evidenceImageUrl = null;
        if (req.file && req.file.buffer) {
            const fileExtension = req.file.originalname ? req.file.originalname.split('.').pop() : 'jpg';
            const fileName = `stock_evd_${productCode}_${Date.now()}.${fileExtension}`;
            evidenceImageUrl = await uploadBufferToDrive(req.file.buffer, req.file.mimetype, fileName);
        }

        // เอาวันที่ปัจจุบัน
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        // หา item ที่เป็น pending ของสาขานี้ ของวันนี้
        const stockItem = await DailyStock.findOne({
            productCode: productCode,
            branch: branch,
            status: 'pending',
            date: { $gte: startOfDay, $lte: endOfDay }
        });

        if (!stockItem) {
            // เช็คว่ามีสินค้านี้แต่สแกนไปแล้วหรืออยู่สาขาอื่นหรือไม่
            const existItem = await DailyStock.findOne({
                productCode: productCode,
                date: { $gte: startOfDay, $lte: endOfDay }
            });

            if (existItem && existItem.branch !== branch) {
                return res.status(400).json({ message: `รหัสสินค้านี้ (${productCode}) เป็นของสาขา ${existItem.branch}` });
            }
            if (existItem && existItem.status !== 'pending') {
                return res.status(400).json({ message: 'สินค้านี้ถูกสแกนตรวจสอบไปแล้ว' });
            }

            return res.status(404).json({ message: 'ไม่พบรหัสสินค้านี้ในรายการตรวจสอบประจำวัน' });
        }

        // อัปเดตข้อมูล
        stockItem.status = 'checked';
        stockItem.verificationStatus = 'waiting';
        stockItem.scannedAt = new Date();
        stockItem.checkedBy = req.user._id || req.user.id;
        stockItem.evidenceImage = evidenceImageUrl;
        if (note) stockItem.note = note;

        await stockItem.save();

        if (typeof logActivity === 'function') {
            logActivity(req.user.id || req.user._id, 'SCAN_DAILY_STOCK', `สแกนตรวจสอบสินค้า ${productCode}`, 'DailyStock', stockItem._id);
        }

        res.status(200).json({
            message: 'ตรวจสอบรายการสำเร็จ',
            stock: stockItem
        });

    } catch (error) {
        console.error('Scan Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการตรวจสอบสต็อก' });
    }
};

// 4. ดึงสรุปผลรายวันของทุกสาขา (พนักงานฝ่ายสต็อก)
exports.getDailySummary = async (req, res) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);

        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        // Auto-update past pending items to not_checked
        try {
            await DailyStock.updateMany(
                { status: 'pending', date: { $lt: startOfDay } },
                {
                    $set: {
                        status: 'not_checked',
                        verificationStatus: 'failed',
                        failReason: 'not_checked'
                    }
                }
            );
        } catch (updateErr) {
            console.error('Auto update past pending error:', updateErr);
        }

        const stocks = await DailyStock.find({
            date: { $gte: startOfDay, $lte: endOfDay }
        }).populate('checkedBy', 'username fullname role').populate('verifiedBy', 'username fullname role');

        const total = stocks.length;
        const checked = stocks.filter(s => s.status === 'checked').length;
        const pending = total - checked;

        res.status(200).json({
            summary: {
                total,
                checked,
                pending
            },
            data: stocks
        });
    } catch (error) {
        console.error('Get Daily Summary Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการดึงข้อมูลสรุปผลรายวัน' });
    }
};

// 5. ดึงข้อมูลรายงานการเช็คสต็อก (ยืดหยุ่นตามช่วงเวลา)
exports.getDailyStockReport = async (req, res) => {
    try {
        const { startDate, endDate, branch, imei } = req.query;

        // Build base query
        let query = {};
        let branchesQuery = {};

        if (imei && imei.trim() !== '') {
            query.productCode = imei.trim();
            if (branch && branch !== 'all') {
                query.branch = branch;
            }
            branchesQuery.productCode = imei.trim();
        } else {
            if (!startDate || !endDate) {
                return res.status(400).json({ message: 'กรุณาระบุช่วงเวลา (startDate, endDate) หรือระบุหมายเลข IMEI' });
            }
            const start = new Date(startDate);
            const end = new Date(endDate);
            query.date = { $gte: start, $lte: end };
            if (branch && branch !== 'all') {
                query.branch = branch;
            }
            branchesQuery.date = { $gte: start, $lte: end };
        }

        // Auto-update past pending items to not_checked
        try {
            const todayStart = new Date();
            todayStart.setHours(0, 0, 0, 0);
            await DailyStock.updateMany(
                { status: 'pending', date: { $lt: todayStart } },
                {
                    $set: {
                        status: 'not_checked',
                        verificationStatus: 'failed',
                        failReason: 'not_checked'
                    }
                }
            );
        } catch (updateErr) {
            console.error('Auto update past pending error:', updateErr);
        }

        // 1. Compute summary stats using fast count queries (database-level)
        const total = await DailyStock.countDocuments(query);
        const pending = await DailyStock.countDocuments({ ...query, status: 'pending' });
        const waiting = await DailyStock.countDocuments({ ...query, status: 'checked', verificationStatus: 'waiting' });
        const success = await DailyStock.countDocuments({ ...query, status: 'checked', verificationStatus: 'success' });
        const notChecked = await DailyStock.countDocuments({ ...query, status: 'not_checked' });
        const failed = await DailyStock.countDocuments({ ...query, status: { $ne: 'not_checked' }, verificationStatus: 'failed' });

        // 2. Fetch distinct branches (fast, database-level)
        const branches = await DailyStock.distinct('branch', branchesQuery);

        // 3. Fetch detailed records with 1000 limit and lean deserialization
        const sortOptions = (imei && imei.trim() !== '') ? { date: 1 } : { date: -1 };
        const stocks = await DailyStock.find(query)
        .select('productCode productName branch status verificationStatus failReason failDetail scannedAt checkedBy evidenceImage expectedQuantity date')
        .sort(sortOptions)
        .limit(1000)
        .populate('checkedBy', 'username fullname role')
        .lean();

        res.status(200).json({
            summary: {
                total,
                pending,
                waiting,
                success,
                notChecked,
                failed
            },
            hasMore: total > 1000,
            limit: 1000,
            branches: branches.filter(Boolean).sort(),
            data: stocks
        });
    } catch (error) {
        console.error('Get Daily Stock Report Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการดึงข้อมูลรายงาน' });
    }
};

// 6. การตรวจสอบและยืนยันข้อมูลจากฝ่ายสต็อก (Double Verification)
exports.verifyStock = async (req, res) => {
    try {
        const { id, decision, reason, detail } = req.body;

        if (!id || !decision) {
            return res.status(400).json({ message: 'ข้อมูลไม่ครบถ้วน' });
        }

        const stock = await DailyStock.findById(id);
        if (!stock) {
            return res.status(404).json({ message: 'ไม่พบข้อมูลรายการตรวจสอบ' });
        }

        if (stock.status !== 'checked') {
            return res.status(400).json({ message: 'รายการยังไม่ได้ถูกตรวจสอบโดยฝ่ายขาย' });
        }

        stock.verifiedBy = req.user._id;
        stock.verifiedAt = new Date();

        if (decision === 'success') {
            stock.verificationStatus = 'success';
        } else if (decision === 'failed') {
            stock.verificationStatus = 'failed';
            stock.failReason = reason;
            stock.failDetail = detail;
        } else if (decision === 'recheck') {
            stock.status = 'pending';
            stock.verificationStatus = 'waiting';
            stock.checkedBy = null;
            stock.scannedAt = null;
            stock.evidenceImage = null;
            stock.failReason = undefined;
            stock.failDetail = undefined;
        } else {
            return res.status(400).json({ message: 'ผลการยืนยันไม่ถูกต้อง' });
        }

        await stock.save();

        res.status(200).json({ message: 'ยืนยันการตรวจสอบสำเร็จ', data: stock });

        // เอาการเรียกใช้งาน Cloudinary background migration ออก เพราะเปลี่ยนมาใช้ Drive ตั้งแต่ตอนอัปโหลดแล้ว

    } catch (error) {
        console.error('Verify Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการยืนยัน' });
    }
};


// 7. แก้ไขข้อมูลรายการสต็อกที่นำเข้ามาแล้ว (ฝ่ายสต็อก) 
exports.editDailyStock = async (req, res) => {
    try {
        const { id } = req.params;
        const { productCode, productName, branch, unit, lot, expectedQuantity } = req.body;

        if (!productCode || !productName || !branch) {
            return res.status(400).json({ message: 'กรุณาส่งข้อมูลให้ครบถ้วน (รหัสสินค้า, ชื่อสินค้า, สาขา)' });
        }

        const stock = await DailyStock.findById(id);
        if (!stock) {
            return res.status(404).json({ message: 'ไม่พบรายการสต็อกนี้' });
        }

        stock.productCode = String(productCode).trim();
        stock.productName = String(productName).trim();
        stock.branch = String(branch).trim();
        if (unit !== undefined) stock.unit = String(unit).trim() || 'เครื่อง';
        if (lot !== undefined) stock.lot = String(lot).trim();
        if (expectedQuantity !== undefined && !isNaN(parseFloat(expectedQuantity))) {
            stock.expectedQuantity = parseFloat(expectedQuantity);
        }

        await stock.save();

        res.status(200).json({ message: 'แก้ไขข้อมูลสำเร็จ', data: stock });
    } catch (error) {
        console.error('Edit Daily Stock Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการแก้ไขข้อมูลสต็อก' });
    }
};

// 8. ดึงข้อมูลเปรียบเทียบสต็อกระหว่างสองวัน (วันฐานและวันเปรียบเทียบ)
exports.getComparisonReport = async (req, res) => {
    try {
        const { baseDate, targetDate } = req.query;
        if (!baseDate || !targetDate) {
            return res.status(400).json({ message: 'กรุณาระบุวันฐาน (baseDate) และวันเปรียบเทียบ (targetDate)' });
        }

        const baseStart = new Date(baseDate);
        baseStart.setHours(0, 0, 0, 0);
        const baseEnd = new Date(baseDate);
        baseEnd.setHours(23, 59, 59, 999);

        const targetStart = new Date(targetDate);
        targetStart.setHours(0, 0, 0, 0);
        const targetEnd = new Date(targetDate);
        targetEnd.setHours(23, 59, 59, 999);

        const baseStocks = await DailyStock.find({
            date: { $gte: baseStart, $lte: baseEnd }
        }).lean();

        const targetStocks = await DailyStock.find({
            date: { $gte: targetStart, $lte: targetEnd }
        }).lean();

        const baseMap = new Map();
        baseStocks.forEach(s => baseMap.set(s.productCode, s));

        const targetMap = new Map();
        targetStocks.forEach(s => targetMap.set(s.productCode, s));

        const changes = [];
        let newItemsCount = 0;
        let transferredInCount = 0;
        let soldOutCount = 0;

        targetStocks.forEach(targetItem => {
            const baseItem = baseMap.get(targetItem.productCode);
            if (!baseItem) {
                changes.push({
                    productCode: targetItem.productCode,
                    productName: targetItem.productName,
                    type: 'NEW',
                    branch: targetItem.branch
                });
                newItemsCount++;
            } else {
                if (baseItem.branch !== targetItem.branch) {
                    changes.push({
                        productCode: targetItem.productCode,
                        productName: targetItem.productName,
                        type: 'TRANSFERRED',
                        fromBranch: baseItem.branch,
                        toBranch: targetItem.branch
                    });
                    transferredInCount++;
                }
            }
        });

        baseStocks.forEach(baseItem => {
            if (!targetMap.has(baseItem.productCode)) {
                changes.push({
                    productCode: baseItem.productCode,
                    productName: baseItem.productName,
                    type: 'SOLD',
                    branch: baseItem.branch
                });
                soldOutCount++;
            }
        });

        res.status(200).json({
            summary: {
                newItems: newItemsCount,
                transferredIn: transferredInCount,
                soldOut: soldOutCount
            },
            details: changes
        });

    } catch (error) {
        console.error('Comparison Report Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการดึงรายงานเปรียบเทียบ' });
    }
};

// Helper Function สำหรับทำ Data Normalization แปลงชื่อรุ่นให้เป็นมาตรฐาน
const normalizePhoneModel = (rawName) => {
    if (!rawName) return 'Unknown';
    
    // รบกวนนำ IMEI ในวงเล็บออกก่อน
    let cleanedName = rawName.replace(/\s*\(\d+\)\s*/g, '').trim();
    const lowerName = cleanedName.toLowerCase();

    // ดักจับ iPad แยกต่างหาก ให้สกัดเฉพาะชื่อรุ่นหลักเหมือน iPhone
    if (lowerName.includes('ipad')) {
        // Regex จับซีรีส์ (pro, air, mini, gen) และเลขรุ่น เช่น 9, 10, 11, 12.9 หรือ m1, m2
        const ipadMatch = lowerName.match(/ipad\s*(pro|air|mini|gen(?:eration)?)?\s*(m?\d+(?:\.\d+)?)/);
        
        if (ipadMatch) {
            let series = ipadMatch[1] ? ipadMatch[1].toLowerCase() : 'gen';
            let version = ipadMatch[2].toUpperCase(); // ให้ M1, M2 ตัวใหญ่

            if (series.startsWith('gen')) series = 'Gen';
            else if (series === 'pro') series = 'Pro';
            else if (series === 'air') series = 'Air';
            else if (series === 'mini') series = 'Mini';
            
            return `iPad ${series} ${version}`.trim();
        }

        // กรณีจับรูปแบบไม่ได้ ให้ใช้วิธีลบคำขยะออกให้สะอาดที่สุดแทน
        let clean = cleanedName.replace(/\b(64|128|256|512)\s*(gb|go)\b/gi, '');
        clean = clean.replace(/\b(1|2)\s*tb\b/gi, '');
        clean = clean.replace(/\b(wifi|cellular|new|มือ\s*2|สี|ดำ|ขาว|เงิน|ทอง|ชมพู|น้ำเงิน|เขียว|ม่วง|เหลือง|แดง|สตาร์ไลท์|มิดไนท์|สเปซเกรย์|space gray|starlight|midnight)\b/gi, '');
        
        return clean.replace(/\s+/g, ' ').trim() || 'iPad';
    }
    
    // Regex จับตัวเลขรุ่น (11-19) และอักษรต่อท้าย (pro max, pm, pro, plus, mini, p)
    // ใช้ Lookaround (?<!\d) และ (?!\d) ป้องกันการจับตัวเลขความจุเช่น 128 หรือ 256
    // เรียงคำเต็มก่อนตัวย่อ และใช้ (?![a-z]) ป้องกันตัว "p" ไปจับตัวอักษรแรกของคำอื่น เช่น Plus, Pro Max, Pink, Purple
    const match = lowerName.match(/(?:iphone\s*)?(?<!\d)(1[1-9])(?!\d)\s*(?:(pro[\s-]*max|p\s*max|pm|pro|plus|mini|p)(?![a-z]))?/);

    if (match) {
        const number = match[1]; // ตัวเลขรุ่น เช่น "14", "15"
        let suffix = (match[2] || '').trim();

        // แปลงอักษรย่อให้เป็นชื่อมาตรฐาน
        if (suffix === 'pm' || /^pro[\s-]*max$/.test(suffix) || /^p\s*max$/.test(suffix)) suffix = 'Pro Max';
        else if (suffix === 'p' || suffix === 'pro') suffix = 'Pro';
        else if (suffix === 'plus') suffix = 'Plus';
        else if (suffix === 'mini') suffix = 'Mini';

        return `iPhone ${number} ${suffix}`.trim();
    }
    
    // ถ้าไม่ใช่ iPhone, iPad หรือจับ Pattern ไม่ได้ ให้คืนค่าข้อความที่ทำความสะอาดตัดวงเล็บแล้ว
    return cleanedName;
};

// 9. สรุปยอดสต็อกคงเหลือแยกตามรุ่นและสาขา (สำหรับพนักงานหน้าร้าน)
exports.getStockBalance = async (req, res) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);

        // ดึงข้อมูลทั้งหมดของวันนี้ (ไม่จำกัดเฉพาะสถานะที่ยืนยันแล้ว)
        const rawStocks = await DailyStock.find({
            date: { $gte: startOfDay, $lte: endOfDay }
        }).lean();

        // จัดโครงสร้าง Master-Detail: Group ตาม Model ก่อน แล้วค่อยแยกตาม Branch
        const groupedData = {};

        rawStocks.forEach(item => {
            const stdName = normalizePhoneModel(item.productName);
            const branch = item.branch || 'Unknown';
            
            // สร้างกลุ่มสำหรับชื่อรุ่นถ้ายีงไม่มี
            if (!groupedData[stdName]) {
                groupedData[stdName] = {
                    model: stdName,
                    totalQuantity: 0,
                    branchesMap: {}
                };
            }
            
            groupedData[stdName].totalQuantity += 1;
            
            // สร้างกลุ่มสำหรับสาขาภายในชื่อรุ่นนั้นๆ
            if (!groupedData[stdName].branchesMap[branch]) {
                groupedData[stdName].branchesMap[branch] = {
                    branchName: branch,
                    quantity: 0,
                    items: []
                };
            }
            
            groupedData[stdName].branchesMap[branch].quantity += 1;
            groupedData[stdName].branchesMap[branch].items.push({
                imei: item.productCode || 'ไม่มี IMEI',
                originalName: item.productName || 'Unknown Product'
            });
        });

        // แปลงรูปแบบ Object ให้กลายเป็น Array ตามที่ออกแบบไว้
        const stockBalance = Object.values(groupedData).map(modelData => {
            const branchesArray = Object.values(modelData.branchesMap).sort((a, b) => {
                if (a.branchName < b.branchName) return -1;
                if (a.branchName > b.branchName) return 1;
                return 0;
            });
            
            return {
                model: modelData.model,
                totalQuantity: modelData.totalQuantity,
                branches: branchesArray
            };
        }).sort((a, b) => {
            if (a.model < b.model) return -1;
            if (a.model > b.model) return 1;
            return 0;
        });

        res.status(200).json(stockBalance);
    } catch (error) {
        console.error('Get Stock Balance Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการดึงข้อมูลสต็อกคงเหลือ' });
    }
};

// 10. รายงานสินค้าค้างสต็อก (> 30 วัน)
exports.getAgingStockReport = async (req, res) => {
    try {
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date();
        endOfDay.setHours(23, 59, 59, 999);
        const today = new Date();

        // 1. ดึงรายการสินค้าทั้งหมดของ "วันนี้"
        // 2. ดึง productCode ทั้งหมดของวันนี้มาเก็บเป็น Array
        const todaysStocks = await DailyStock.find({
            date: { $gte: startOfDay, $lte: endOfDay }
        }).select('productCode').lean();

        const todaysProductCodes = [...new Set(todaysStocks.map(s => s.productCode).filter(Boolean))];

        if (todaysProductCodes.length === 0) {
            return res.status(200).json({ totalAging: 0, branches: [] });
        }

        // 3. นำ Array ของ productCode ไป Query ด้วย Aggregation
        const pipeline = [
            { $match: { productCode: { $in: todaysProductCodes } } },
            {
                $group: {
                    _id: "$productCode",
                    firstImportDate: { $min: "$date" },
                    productName: { $last: "$productName" },
                    branch: { $last: "$branch" }
                }
            }
        ];

        const aggregatedStocks = await DailyStock.aggregate(pipeline);

        // 4 & 5. คำนวณ agingDays และ กรอง >= 30 วัน
        const agingItems = [];
        aggregatedStocks.forEach(item => {
            const firstDate = new Date(item.firstImportDate);
            const diffTime = today - firstDate;
            const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
            
            if (diffDays >= 30) {
                agingItems.push({
                    productCode: item._id,
                    productName: item.productName,
                    branch: item.branch,
                    firstImportDate: item.firstImportDate,
                    agingDays: diffDays
                });
            }
        });

        // 6. นำรายการที่กรองแล้วมาจัดกลุ่มตามสาขา
        const totalAging = agingItems.length;
        const branchesMap = {};

        agingItems.forEach(item => {
            const b = item.branch || 'Unknown';
            if (!branchesMap[b]) {
                branchesMap[b] = {
                    branchName: b,
                    count: 0,
                    items: []
                };
            }
            branchesMap[b].count += 1;
            branchesMap[b].items.push(item);
        });

        const branchesArray = Object.values(branchesMap).sort((a, b) => {
            if (a.branchName < b.branchName) return -1;
            if (a.branchName > b.branchName) return 1;
            return 0;
        });

        // 7. ส่ง Response
        res.status(200).json({
            totalAging,
            branches: branchesArray
        });

    } catch (error) {
        console.error('Get Aging Stock Report Error:', error);
        res.status(500).json({ message: 'เกิดข้อผิดพลาดในการคำนวณ Aging Stock' });
    }
};
