import React, { useState, useEffect } from 'react';
import { collection, onSnapshot, query, orderBy, limit, where } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { handleFirestoreError, OperationType } from '../lib/errorHandlers';
import { useWarehouse } from '../contexts/WarehouseContext';
import { processTransaction, deleteTransaction, inspectRetur, releaseFromHold, disposeBrokenStock, releaseFromBroken, importReturLogs, bulkUpdateSpecialStock } from '../services/rekapService';
import { SKU } from '../types';
import { sortSkusByModelAndVariant } from '../utils/skuSorter';
import { Trash2, RotateCcw, AlertCircle, PackageCheck, PauseCircle, XCircle, Wrench, CheckCircle2, History, X, Download, Upload, FileSpreadsheet, ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import * as XLSX from 'xlsx';

interface LogEntry {
  id: string;
  skuId: string;
  skuName: string;
  quantity: number;
  receiptId: string;
  date: string;
  createdAt: any;
  type?: string;
  pcsPerCarton?: number;
  inputMode?: 'PCS' | 'CARTON';
  reason?: string;
}

const DataRetur: React.FC = () => {
  const { activeWarehouse } = useWarehouse();
  const [skus, setSkus] = useState<SKU[]>([]);
  const [selectedSku, setSelectedSku] = useState('');
  const [documentNo, setDocumentNo] = useState('');
  const [returType, setReturType] = useState<'RETUR' | 'CANCEL'>('RETUR');
  const [reason, setReason] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [inputMode, setInputMode] = useState<'PCS' | 'CARTON'>('PCS');
  const [numCartons, setNumCartons] = useState(0);
  const [extraPcs, setExtraPcs] = useState(0);
  const [pcsPerCartonOverride, setPcsPerCartonOverride] = useState(0);
  const [date, setDate] = useState(new Date().toISOString().split('T')[0]);
  
  const selectedSkuData = skus.find(s => s.internalId === selectedSku);
  const existingMultipliers = Array.from(new Set([
    1,
    ...(selectedSkuData?.pcsPerCarton && selectedSkuData.pcsPerCarton > 1 ? [selectedSkuData.pcsPerCarton] : []),
    ...(selectedSkuData?.detailedStock ? Object.keys(selectedSkuData.detailedStock).map(Number) : [])
  ]))
  .filter(n => n >= 1)
  .sort((a, b) => b - a);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [inputPage, setInputPage] = useState(1);
  const [inspeksiPage, setInspeksiPage] = useState(1);
  const itemsPerPage = 50;
  const [error, setError] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [isDeleting, setIsDeleting] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [skuAction, setSkuAction] = useState<{sku: SKU, type: 'HOLD' | 'RUSAK'} | null>(null);
  const [actionQuantity, setActionQuantity] = useState<number>(0);
  const [selectedPcsPerCarton, setSelectedPcsPerCarton] = useState<number>(0);
  const [activeSubTab, setActiveSubTab] = useState<'INPUT' | 'INSPEKSI' | 'HOLD' | 'RUSAK'>('INPUT');
  const [viewMode, setViewMode] = useState<'LOG' | 'SUMMARY'>('LOG');
  const [showExportMenu, setShowExportMenu] = useState(false);

  // Inspection states
  const [inspectingItem, setInspectingItem] = useState<LogEntry | null>(null);
  const [inspectQuantity, setInspectQuantity] = useState<number>(0);
  const [inspectionStep, setInspectionStep] = useState<'QUANTITY' | 'CONDITION' | 'REPAIR' | 'TARGET'>('QUANTITY');
  const [selectedCondition, setSelectedCondition] = useState<'BAGUS' | 'RUSAK' | null>(null);
  const [isRepairable, setIsRepairable] = useState<boolean | null>(null);

  const handleExport = (mode: 'FULL' | 'TEMPLATE' = 'FULL') => {
    setError('');
    console.log('handleExport started', { mode, activeSubTab, warehouse: activeWarehouse?.name });

    if (!activeWarehouse) {
      setError('Gudang aktif tidak terdeteksi');
      return;
    }

    let dataToExport: any[] = [];
    let filename = '';
    const dateStr = new Date().toISOString().split('T')[0];

    if (activeSubTab === 'INSPEKSI') {
      if (mode === 'TEMPLATE') {
        dataToExport = [{
          'Tanggal': dateStr,
          'SKU ID': 'CONTOH-SKU',
          'Nama Barang': 'Contoh Barang',
          'Ref Dokumen': 'REF-001',
          'Alasan': 'Contoh Alasan',
          'Jumlah (PCS)': 10
        }];
        filename = `Template_Import_Retur_${activeWarehouse.name}.xlsx`;
      } else {
        if (viewMode === 'LOG') {
          dataToExport = logs.map(l => ({
            'Tanggal': l.date,
            'SKU ID': l.skuId,
            'Nama Barang': l.skuName,
            'Ref Dokumen': l.receiptId,
            'Alasan': l.reason,
            'Jumlah (PCS)': l.quantity
          }));
          filename = `Riwayat_Retur_${activeWarehouse.name}_${dateStr}.xlsx`;
        } else {
          dataToExport = summaryData.map(s => ({
            'SKU ID': s.skuId,
            'Nama Barang': s.skuName,
            'Jumlah Pending Cek (PCS)': s.totalQty,
            'Frekuensi': s.count
          }));
          filename = `Pending_Inspeksi_${activeWarehouse.name}_${dateStr}.xlsx`;
        }
      }
    } else if (activeSubTab === 'HOLD') {
      if (mode === 'TEMPLATE') {
        dataToExport = [{
          'SKU ID': 'CONTOH-SKU',
          'Nama Barang': 'Contoh Barang',
          'Stok Hold (PCS)': 0
        }];
        filename = `Template_Import_Hold_${activeWarehouse.name}.xlsx`;
      } else {
        dataToExport = skus
          .filter(s => (s.holdStock || 0) > 0)
          .map(s => ({
            'SKU ID': s.id,
            'Nama Barang': s.name,
            'Stok Hold (PCS)': s.holdStock || 0
          }));
        filename = `Stok_Hold_${activeWarehouse.name}_${dateStr}.xlsx`;
      }
    } else if (activeSubTab === 'RUSAK') {
      if (mode === 'TEMPLATE') {
        dataToExport = [{
          'SKU ID': 'CONTOH-SKU',
          'Nama Barang': 'Contoh Barang',
          'Stok Rusak (PCS)': 0
        }];
        filename = `Template_Import_Rusak_${activeWarehouse.name}.xlsx`;
      } else {
        dataToExport = skus
          .filter(s => (s.brokenStock || 0) > 0)
          .map(s => ({
            'SKU ID': s.id,
            'Nama Barang': s.name,
            'Stok Rusak (PCS)': s.brokenStock || 0
          }));
        filename = `Stok_Rusak_${activeWarehouse.name}_${dateStr}.xlsx`;
      }
    }

    console.log('Data to export length:', dataToExport.length);

    if (dataToExport.length === 0) {
      setError(`Tidak ada data ${activeSubTab === 'INSPEKSI' ? 'pending inspeksi' : activeSubTab === 'HOLD' ? 'stok hold' : 'stok rusak'} untuk diekspor`);
      return;
    }

    try {
      const ws = XLSX.utils.json_to_sheet(dataToExport);
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "Data");
      XLSX.writeFile(wb, filename);
      console.log('Export successful');
    } catch (err) {
      console.error('Export error:', err);
      setError('Gagal mengekspor file Excel');
    }
  };

  const handleImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !activeWarehouse) return;

    const reader = new FileReader();
    reader.onload = async (evt) => {
      try {
        setIsProcessing(true);
        const bstr = evt.target?.result;
        const wb = XLSX.read(bstr, { type: 'binary' });
        const wsname = wb.SheetNames[0];
        const ws = wb.Sheets[wsname];
        const data = XLSX.utils.sheet_to_json(ws) as any[];

        if (activeSubTab === 'INSPEKSI') {
          const records = data.map(row => ({
            skuId: String(row['SKU ID'] || row['skuId'] || ''),
            skuName: String(row['Nama Barang'] || row['skuName'] || ''),
            quantity: Number(row['Jumlah (PCS)'] || row['quantity'] || 0),
            receiptId: String(row['Ref Dokumen'] || row['receiptId'] || 'IMPORT'),
            date: String(row['Tanggal'] || row['date'] || new Date().toISOString().split('T')[0]),
            reason: String(row['Alasan'] || row['reason'] || 'Import Massal')
          })).filter(r => r.skuId && r.quantity > 0);

          if (records.length === 0) throw new Error('Data tidak valid atau kosong');
          await importReturLogs(activeWarehouse.id, records);
        } else {
          const type = activeSubTab as 'HOLD' | 'RUSAK';
          const qtyField = type === 'HOLD' ? 'Stok Hold (PCS)' : 'Stok Rusak (PCS)';
          const records = data.map(row => ({
            skuId: String(row['SKU ID'] || row['skuId'] || ''),
            skuName: String(row['Nama Barang'] || row['skuName'] || ''),
            quantity: Number(row[qtyField] || row['quantity'] || 0)
          })).filter(r => r.skuId && r.quantity >= 0);

          if (records.length === 0) throw new Error('Data tidak valid atau kosong');
          await bulkUpdateSpecialStock(activeWarehouse.id, type, records);
        }
        
        setError('');
        // Alert success? Use a small state or just let the lists update
      } catch (err) {
        console.error(err);
        setError(`Gagal impor: ${err instanceof Error ? err.message : 'Format file salah'}`);
      } finally {
        setIsProcessing(false);
        e.target.value = ''; // Reset input
      }
    };
    reader.readAsBinaryString(file);
  };

  useEffect(() => {
    setSelectedSku('');
    setSkuAction(null);
    setInspectingItem(null);
    if (!activeWarehouse) return;

    const unsubSkus = onSnapshot(query(collection(db, 'skus'), where('warehouseId', '==', activeWarehouse.id)), (snap) => {
      const mappedSkus = snap.docs.map(doc => {
        const data = doc.data();
        return { ...data, internalId: doc.id, id: data.id || doc.id.split('_').slice(1).join('_') } as SKU;
      });
      setSkus(sortSkusByModelAndVariant(mappedSkus));
    }, (error) => {
      console.error("Error fetching skus in DataRetur:", error);
      handleFirestoreError(error, OperationType.LIST, 'skus');
    });

    const q = query(
      collection(db, 'history/retur/records'),
      where('warehouseId', '==', activeWarehouse.id),
      orderBy('createdAt', 'desc'),
      limit(500)
    );
    const unsubLogs = onSnapshot(q, (snap) => {
      setLogs(snap.docs.map(doc => ({ id: doc.id, ...doc.data() } as LogEntry)));
    }, (error) => {
      console.error("Error fetching logs in DataRetur:", error);
      handleFirestoreError(error, OperationType.LIST, 'history/retur/records');
    });

    return () => {
      unsubSkus();
      unsubLogs();
    };
  }, [activeWarehouse]);

  useEffect(() => {
    setInputPage(1);
    setInspeksiPage(1);
  }, [activeWarehouse, activeSubTab, viewMode]);

  const handleDelete = async (id: string) => {
    if (confirmDeleteId !== id) {
      setConfirmDeleteId(id);
      return;
    }
    setConfirmDeleteId(null);
    setIsDeleting(id);
    try {
      await deleteTransaction('RETUR', id);
    } catch (err) {
      console.error(err);
      setError('Gagal menghapus data retur.');
    } finally {
      setIsDeleting(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (!selectedSku) return setError('Pilih SKU!');
    if (!documentNo) return setError('Isi nomor dokumen!');
    if (returType === 'CANCEL' && !reason) return setError('Alasan wajib diisi untuk transaksi CANCEL!');
    if (quantity <= 0) return setError('Jumlah harus lebih dari 0!');
    if (!activeWarehouse) return setError('Pilih gudang terlebih dahulu!');

    setIsProcessing(true);
    try {
      await processTransaction('RETUR', {
        skuId: selectedSkuData?.id || selectedSku,
        internalSkuId: selectedSkuData?.internalId || selectedSku,
        skuName: selectedSkuData?.name,
        quantity,
        receiptId: documentNo,
        reason: reason ? `[${returType}] ${reason}` : `[${returType}] Tanpa Alasan`,
        date,
        warehouseId: activeWarehouse.id,
        pcsPerCarton: inputMode === 'CARTON' ? (pcsPerCartonOverride || 1) : 1
      });
      setDocumentNo('');
      setReason('');
      setReturType('RETUR');
      setQuantity(1);
      setNumCartons(0);
      setExtraPcs(0);
    } catch (err) {
      setError('Gagal memproses data retur.');
    } finally {
      setIsProcessing(false);
    }
  };

  const handlePerformInspection = async (target: 'JUAL' | 'HOLD' | 'RUSAK') => {
    if (!inspectingItem || !activeWarehouse) return;
    setIsProcessing(true);
    try {
      await inspectRetur({
        skuId: inspectingItem.skuId,
        internalSkuId: (inspectingItem as any).internalId,
        skuName: inspectingItem.skuName,
        quantity: inspectQuantity,
        target,
        warehouseId: activeWarehouse.id,
        condition: selectedCondition!,
        repairable: isRepairable ?? undefined,
        pcsPerCarton: inspectingItem.pcsPerCarton
      });
      setInspectingItem(null);
      setInspectionStep('QUANTITY');
      setSelectedCondition(null);
      setIsRepairable(null);
      setInspectQuantity(0);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Gagal memproses inspeksi.';
      // Check if it's our JSON error format
      try {
        const parsed = JSON.parse(msg);
        setError(`Error: ${parsed.error || 'Firestore Error'}`);
      } catch {
        setError(msg);
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const summaryData = skus
    .map(sku => {
      const skuCode = (sku.id || '').trim().toUpperCase();
      const sameCodeSkus = skus.filter(s => (s.id || '').trim().toUpperCase() === skuCode);
      const skuLogs = logs.filter(log => {
        if ((log as any).isAutoProcessed) return false;
        const logCode = (log.skuId || '').trim().toUpperCase();
        if (logCode !== skuCode) return false;
        if (sameCodeSkus.length > 1 && log.skuName && sku.name) {
          return log.skuName.trim().toLowerCase() === sku.name.trim().toLowerCase();
        }
        return true;
      });
      const logsTotalQty = skuLogs.reduce((sum, l) => sum + (Number(l.quantity) || 0), 0);
      const totalQty = skuLogs.length > 0 ? logsTotalQty : Math.max(0, sku.returnStock || 0);
      return {
        internalId: sku.internalId,
        skuId: sku.id,
        skuName: sku.name,
        totalQty,
        count: skuLogs.length || (totalQty > 0 ? 1 : 0),
        logIds: skuLogs.map(l => l.id)
      };
    })
    .filter(item => item.totalQty > 0)
    .sort((a, b) => b.totalQty - a.totalQty);

  // Pagination for Input subtab (Activity Stream)
  const totalInputPages = Math.ceil(logs.length / itemsPerPage) || 1;
  const activeInputPage = Math.min(inputPage, totalInputPages) || 1;
  const paginatedInputLogs = logs.slice((activeInputPage - 1) * itemsPerPage, activeInputPage * itemsPerPage);

  // Pagination for Inspeksi subtab (Daftar Riwayat)
  const totalInspeksiPages = Math.ceil(logs.length / itemsPerPage) || 1;
  const activeInspeksiPage = Math.min(inspeksiPage, totalInspeksiPages) || 1;
  const paginatedInspeksiLogs = logs.slice((activeInspeksiPage - 1) * itemsPerPage, activeInspeksiPage * itemsPerPage);

  return (
    <div className="space-y-8">
      {/* Global Error Display */}
      <AnimatePresence>
        {error && (
          <motion.div
            initial={{ opacity: 0, y: -20 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
            className="bg-rose-50 border border-rose-200 text-rose-600 px-6 py-4 rounded-2xl flex items-center gap-3 shadow-sm"
          >
            <AlertCircle className="w-5 h-5 flex-shrink-0" />
            <p className="text-xs font-black uppercase tracking-widest">{error}</p>
            <button onClick={() => setError('')} className="ml-auto text-rose-400 hover:text-rose-600 p-1">
              <X className="w-4 h-4" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Sub Menu Navigation */}
      <div className="flex flex-wrap items-center justify-between bg-white p-2 rounded-2xl border border-slate-200 shadow-sm gap-2">
        <div className="flex flex-wrap gap-2">
          {[
            { id: 'INPUT', label: 'Input Retur', icon: AlertCircle },
            { id: 'INSPEKSI', label: 'Inspeksi Produk', icon: PackageCheck },
            { id: 'HOLD', label: 'Stok Hold', icon: PauseCircle },
            { id: 'RUSAK', label: 'Stok Rusak', icon: XCircle },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveSubTab(tab.id as any)}
              className={`flex items-center gap-2 px-6 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${
                activeSubTab === tab.id 
                  ? 'bg-rose-500 text-white shadow-lg shadow-rose-100' 
                  : 'text-slate-400 hover:text-slate-600 hover:bg-slate-50'
              }`}
            >
              <tab.icon className="w-4 h-4" />
              {tab.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 pr-2">
           {['INSPEKSI', 'HOLD', 'RUSAK'].includes(activeSubTab) && (
             <div className="flex items-center gap-2">
               <div className="relative">
                 <button
                   onClick={() => setShowExportMenu(!showExportMenu)}
                   className="flex items-center gap-2 px-4 py-2 bg-emerald-50 text-emerald-600 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-emerald-100 transition-all border border-emerald-100 shadow-sm"
                   title="Opsi Export Excel"
                 >
                   <Download className="w-3.5 h-3.5" />
                   Export
                   <ChevronDown className={`w-3 h-3 transition-transform duration-200 ${showExportMenu ? 'rotate-180' : ''}`} />
                 </button>

                 <AnimatePresence>
                   {showExportMenu && (
                     <>
                       <div 
                         className="fixed inset-0 z-[100]" 
                         onClick={() => setShowExportMenu(false)} 
                       />
                       <motion.div
                         initial={{ opacity: 0, y: 10, scale: 0.95 }}
                         animate={{ opacity: 1, y: 0, scale: 1 }}
                         exit={{ opacity: 0, y: 10, scale: 0.95 }}
                         className="absolute right-0 mt-2 w-48 bg-white rounded-2xl border border-slate-200 shadow-xl z-[101] overflow-hidden"
                       >
                         <div className="p-2 space-y-1">
                           <button
                             onClick={() => {
                               handleExport('FULL');
                               setShowExportMenu(false);
                             }}
                             className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 rounded-xl transition-colors group"
                           >
                             <div className="bg-emerald-50 w-8 h-8 rounded-lg flex items-center justify-center group-hover:bg-emerald-100 transition-colors">
                               <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                             </div>
                             <div className="flex flex-col">
                               <span className="text-[10px] font-black text-slate-700 uppercase tracking-tight">Export Data</span>
                               <span className="text-[8px] font-bold text-slate-400 uppercase tracking-tighter">Dengan Isi Data</span>
                             </div>
                           </button>
                           <button
                             onClick={() => {
                               handleExport('TEMPLATE');
                               setShowExportMenu(false);
                             }}
                             className="w-full flex items-center gap-3 px-4 py-3 text-left hover:bg-slate-50 rounded-xl transition-colors group"
                             title="Download template untuk diimpor kembali"
                           >
                             <div className="bg-indigo-50 w-8 h-8 rounded-lg flex items-center justify-center group-hover:bg-indigo-100 transition-colors">
                               <Download className="w-4 h-4 text-indigo-600" />
                             </div>
                             <div className="flex flex-col">
                               <span className="text-[10px] font-black text-slate-700 uppercase tracking-tight">Export Template</span>
                               <span className="text-[8px] font-bold text-slate-400 uppercase tracking-tighter">Header Saja (Untuk Import)</span>
                             </div>
                           </button>
                         </div>
                       </motion.div>
                     </>
                   )}
                 </AnimatePresence>
               </div>

               <label className="flex items-center gap-2 px-4 py-2 bg-indigo-50 text-indigo-600 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-indigo-100 transition-all border border-indigo-100 cursor-pointer shadow-sm">
                 <Upload className="w-3.5 h-3.5" />
                 Import
                 <input type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={handleImport} disabled={isProcessing} />
               </label>
             </div>
           )}
           <div className="px-6 hidden xl:block">
              <span className="text-[10px] font-black text-slate-300 uppercase tracking-[0.3em]">Retur Management System</span>
           </div>
        </div>
      </div>

      <AnimatePresence mode="wait">
        {activeSubTab === 'INPUT' ? (
          <motion.div
            key="input-form"
            initial={{ opacity: 0, x: -20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: 20 }}
            className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start"
          >
            {/* Operations Panel */}
            <div className="xl:col-span-4 space-y-6">
              <div className="bg-white rounded-[2rem] border border-slate-200 shadow-2xl shadow-slate-200/40 p-8">
                <div className="flex items-center gap-4 mb-8">
                  <div className="bg-rose-500/10 p-3 rounded-2xl">
                    <RotateCcw className="w-8 h-8 text-rose-600" />
                  </div>
                  <div>
                    <h2 className="text-2xl font-black text-slate-900 tracking-tight leading-none italic uppercase">Input <span className="text-rose-500">RETUR</span></h2>
                    <p className="text-[10px] font-black text-slate-400 uppercase tracking-[0.2em] mt-1">Return Goods Entry</p>
                  </div>
                </div>

                <form onSubmit={handleSubmit} className="space-y-6">
                  <div className="space-y-4">
                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 ml-1">Tanggal</label>
                        <input
                          type="date"
                          required
                          value={date}
                          onChange={(e) => setDate(e.target.value)}
                          className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl focus:ring-4 focus:ring-rose-100 focus:border-rose-400 focus:bg-white outline-none transition-all font-bold text-slate-700 text-sm"
                        />
                      </div>
                      <div className="space-y-2">
                        <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 ml-1">Ref Nota/SJ</label>
                        <input
                          type="text"
                          required
                          value={documentNo}
                          onChange={(e) => setDocumentNo(e.target.value)}
                          placeholder="Wajib Isi"
                          className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl focus:ring-4 focus:ring-rose-100 focus:border-rose-400 focus:bg-white outline-none transition-all font-bold text-slate-700 text-sm"
                        />
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4">
                      <div className="space-y-2">
                        <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 ml-1">Inventory Item</label>
                        <div className="relative">
                          <select
                            required
                            value={selectedSku}
                            onChange={(e) => {
                              const intId = e.target.value;
                              setSelectedSku(intId);
                            }}
                            className="w-full px-4 py-3.5 bg-slate-50 border border-slate-200 rounded-2xl focus:ring-4 focus:ring-rose-100 focus:border-rose-400 focus:bg-white outline-none transition-all font-bold text-slate-700 appearance-none uppercase cursor-pointer"
                          >
                            <option value="">-- PILIH BARANG --</option>
                            {skus.map(sku => (
                              <option key={sku.internalId} value={sku.internalId}>{sku.id} | {sku.name}</option>
                            ))}
                          </select>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 ml-1">Jenis</label>
                        <select
                          required
                          value={returType}
                          onChange={(e) => setReturType(e.target.value as 'RETUR' | 'CANCEL')}
                          className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl outline-none font-bold text-sm text-slate-700"
                        >
                          <option value="RETUR">RETUR</option>
                          <option value="CANCEL">CANCEL</option>
                        </select>
                      </div>
                    </div>

                    <div className="space-y-4 pt-2">
                      <div className="flex bg-slate-100 p-1 rounded-xl">
                        {['PCS', 'CARTON'].map(mode => (
                          <button
                            key={mode}
                            type="button"
                            onClick={() => {
                              setInputMode(mode as any);
                              if (mode === 'PCS') {
                                setQuantity(1);
                              } else {
                                setQuantity(0);
                              }
                              setNumCartons(0);
                              setExtraPcs(0);
                              if (mode === 'CARTON') {
                                setPcsPerCartonOverride(selectedSkuData?.pcsPerCarton || 0);
                              }
                            }}
                            className={`flex-1 py-3 text-[10px] font-black uppercase tracking-widest rounded-lg transition-all ${inputMode === mode ? 'bg-white text-rose-600 shadow-sm' : 'text-slate-400'}`}
                          >
                            {mode === 'PCS' ? 'Pcs (Eceran)' : 'Input Dus'}
                          </button>
                        ))}
                      </div>

                      {inputMode === 'PCS' ? (
                        <div className="space-y-4">
                          <div className="space-y-2">
                            <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 text-center block w-full">
                              QTY RETUR (PCS)
                            </label>
                            <input
                              type="number"
                              required
                              min="1"
                              value={quantity || ''}
                              onChange={(e) => setQuantity(Number(e.target.value))}
                              placeholder="1"
                              className="w-full px-4 py-5 bg-slate-50/50 border border-slate-100 rounded-2xl focus:ring-4 focus:ring-rose-500/5 focus:border-rose-500 focus:bg-white transition-all font-black text-4xl text-rose-600 placeholder:text-slate-100 text-center tabular-nums outline-none"
                            />
                          </div>
                        </div>
                      ) : (
                        <div className="space-y-4">
                          <div className="grid grid-cols-2 gap-4">
                            <div className="space-y-2 text-center">
                              <label className="text-[10px] font-black uppercase tracking-widest text-slate-400">Jml Dus</label>
                              <input
                                type="number"
                                required
                                min="0"
                                value={numCartons || ''}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setNumCartons(val);
                                  setQuantity((val * (pcsPerCartonOverride || 0)) + extraPcs);
                                }}
                                className="w-full px-4 py-4 bg-slate-50 border border-slate-100 rounded-xl font-black text-2xl text-rose-600 text-center tabular-nums outline-none focus:ring-4 focus:ring-rose-500/5 focus:border-rose-500"
                              />
                            </div>
                            <div className="space-y-2 text-center">
                              <label className="text-[10px] font-black uppercase tracking-widest text-slate-400">Pcs Sisa</label>
                              <input
                                type="number"
                                required
                                min="0"
                                value={extraPcs || ''}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setExtraPcs(val);
                                  setQuantity((numCartons * (pcsPerCartonOverride || 0)) + val);
                                }}
                                className="w-full px-4 py-4 bg-slate-50 border border-slate-100 rounded-xl font-black text-2xl text-rose-600 text-center outline-none focus:ring-4 focus:ring-rose-500/5 focus:border-rose-500"
                              />
                            </div>
                          </div>

                          <div className="space-y-2 text-center bg-slate-50 p-4 rounded-xl border border-slate-100">
                            <label className="text-[10px] font-black uppercase tracking-widest text-slate-400">Isi Per Dus (Multiplier)</label>
                            <input
                              type="number"
                              required
                              min="1"
                              value={pcsPerCartonOverride || ''}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                setPcsPerCartonOverride(val);
                                setQuantity((numCartons * (val || 0)) + extraPcs);
                              }}
                              placeholder="Default SKU"
                              className="w-full px-4 py-3 bg-white border border-slate-200 rounded-xl font-black text-xl text-rose-600 text-center outline-none focus:ring-4 focus:ring-rose-500/5 focus:border-rose-500 shadow-sm"
                            />
                          </div>
                        </div>
                      )}
                    </div>

                    {quantity > 0 && (
                      <div className="pt-2 animate-in fade-in slide-in-from-top-2 duration-300">
                        <div className="bg-rose-50/50 rounded-2xl border border-rose-100 p-4 text-center">
                          <p className="text-[10px] font-black text-rose-400 uppercase tracking-widest mb-1">Total Retur</p>
                          <p className="text-xl font-black text-rose-600 tabular-nums">
                            {inputMode === 'CARTON' 
                              ? `${numCartons} DUS ${extraPcs > 0 ? `+ ${extraPcs} PCS` : ''} (ISI ${pcsPerCartonOverride})` 
                              : `${quantity.toLocaleString()} PCS`}
                          </p>
                        </div>
                      </div>
                    )}

                    <div className="space-y-2">
                      <label className="text-[10px] font-black uppercase tracking-widest text-slate-400 ml-1">Alasan</label>
                      <textarea
                        value={reason || ''}
                        onChange={(e) => setReason(e.target.value)}
                        placeholder="Ketik alasan pembatalan/retur..."
                        className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl focus:ring-4 focus:ring-rose-100 focus:border-rose-400 focus:bg-white outline-none transition-all font-bold text-slate-700 text-sm h-24 resize-none"
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    disabled={isProcessing}
                    className="w-full bg-slate-900 hover:bg-black text-white font-black py-4 rounded-2xl transition-all shadow-xl active:scale-[0.98] disabled:opacity-50 flex items-center justify-center gap-2 uppercase tracking-widest text-sm"
                  >
                    {isProcessing ? 'Processing...' : 'Simpan Data Retur'}
                  </button>
                </form>
              </div>
            </div>

            {/* Activity Stream */}
            <div className="xl:col-span-8">
              <div className="bg-white rounded-[2.5rem] border border-slate-200 shadow-2xl shadow-slate-200/30 overflow-hidden flex flex-col h-full min-h-[500px]">
                <div className="p-8 border-b border-slate-50 flex items-center justify-between">
                  <h3 className="text-sm font-black text-slate-500 uppercase tracking-widest leading-none">Activity Stream</h3>
                  <div className="bg-rose-100 text-rose-600 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest leading-none">
                    Realtime Logs
                  </div>
                </div>
                
                <div className="overflow-x-auto flex-1">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="bg-slate-50/50 text-slate-400 text-[10px] uppercase font-black tracking-widest border-b border-slate-100">
                        <th className="px-8 py-5">Tanggal</th>
                        <th className="px-6 py-5">Barang</th>
                        <th className="px-6 py-5">Ref / Alasan</th>
                        <th className="px-6 py-5 text-center">Carton/Dus</th>
                        <th className="px-8 py-5 text-right w-20">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-50">
                      {logs.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-32 text-center">
                            <div className="flex flex-col items-center justify-center">
                              <RotateCcw className="w-16 h-16 mb-4 text-slate-100" />
                              <p className="font-bold text-slate-400 uppercase tracking-widest text-xs">Belum Ada Riwayat Retur</p>
                            </div>
                          </td>
                        </tr>
                      ) : paginatedInputLogs.map((log) => (
                        <tr key={log.id} className="group hover:bg-slate-50/50 transition-colors">
                          <td className="px-8 py-6 whitespace-nowrap">
                            <span className="text-[11px] font-black text-slate-900">{log.date}</span>
                          </td>
                          <td className="px-6 py-6">
                            <div className="flex flex-col">
                              <span className="text-[14px] font-bold font-mono text-[#3703ff] tracking-wider uppercase leading-none mb-1">#{log.skuId}</span>
                              <span className="text-xs font-black text-slate-500 uppercase leading-tight">{log.skuName}</span>
                            </div>
                          </td>
                          <td className="px-6 py-6 max-w-xs">
                            <div className="flex flex-col">
                              <span className="text-[10px] font-black text-rose-600 uppercase tracking-tighter mb-1">Ref: {log.receiptId}</span>
                              <p className="text-[11px] font-bold text-slate-400 italic line-clamp-1">{log.reason || "-"}</p>
                            </div>
                          </td>
                          <td className="px-6 py-6 text-center whitespace-nowrap">
                            <div className="flex flex-col items-center">
                                {(() => {
                                  const sku = skus.find(s => s.id === log.skuId);
                                  const perCarton = log.pcsPerCarton || sku?.pcsPerCarton || 1;

                                  if (perCarton <= 1 || (log as any).inputMode === 'PCS') {
                                    return (
                                      <div className="flex flex-col items-center">
                                        <span className="text-[10px] font-black text-rose-600 bg-rose-50 px-2 py-1 rounded border border-rose-100 uppercase tracking-widest whitespace-nowrap">
                                          0 DUS
                                        </span>
                                        <span className="text-[8px] font-bold text-rose-500 uppercase mt-0.5 tabular-nums">
                                          + {log.quantity} PCS
                                        </span>
                                      </div>
                                    );
                                  }

                                  const dus = Math.floor(log.quantity / perCarton);
                                  const sisa = log.quantity % perCarton;
                                  return (
                                    <div className="flex flex-col items-center">
                                      <span className="text-[10px] font-black text-rose-600 bg-rose-50 px-2 py-1 rounded border border-rose-100 uppercase tracking-widest whitespace-nowrap">
                                        + {dus} DUS
                                      </span>
                                      {sisa > 0 && (
                                        <span className="text-[8px] font-bold text-rose-500 uppercase mt-0.5 tabular-nums">
                                          + {sisa} PCS
                                        </span>
                                      )}
                                      <span className="text-[7px] font-bold text-slate-400 uppercase tracking-tighter mt-0.5 leading-none shadow-sm">
                                        Total: {log.quantity} PCS (Isi {perCarton})
                                      </span>
                                    </div>
                                  );
                                })()}
                            </div>
                          </td>
                          <td className="px-8 py-6 text-right">
                            <div className="flex items-center justify-end gap-2">
                              {confirmDeleteId === log.id ? (
                                  <div className="flex items-center gap-1">
                                    <button
                                      onClick={() => handleDelete(log.id)}
                                      className="bg-red-600 text-white p-2 rounded-lg"
                                    >
                                      <Trash2 className="w-3 h-3" />
                                    </button>
                                    <button
                                      onClick={() => setConfirmDeleteId(null)}
                                      className="text-[10px] font-black text-slate-400 px-2"
                                    >
                                      X
                                    </button>
                                  </div>
                              ) : (
                                <button
                                  onClick={() => setConfirmDeleteId(log.id)}
                                  disabled={isDeleting === log.id}
                                  className="w-9 h-9 flex items-center justify-center text-slate-200 hover:text-red-500 opacity-0 group-hover:opacity-100 transition-all"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Pagination Controls */}
                {totalInputPages > 1 && (
                  <div className="px-8 py-5 border-t border-slate-50 flex flex-col sm:flex-row items-center justify-between gap-4 bg-white">
                    <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">
                      Menampilkan <span className="text-slate-900 font-black tabular-nums">{Math.min(logs.length, (activeInputPage - 1) * itemsPerPage + 1)}</span> - <span className="text-slate-900 font-black tabular-nums">{Math.min(logs.length, activeInputPage * itemsPerPage)}</span> dari <span className="text-slate-900 font-black tabular-nums">{logs.length}</span> data
                    </p>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setInputPage(Math.max(1, activeInputPage - 1))}
                        disabled={activeInputPage === 1}
                        className="p-2 rounded-xl border border-slate-100 text-slate-500 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
                      >
                        <ChevronLeft className="w-4 h-4" />
                      </button>
                      {Array.from({ length: totalInputPages }, (_, idx) => idx + 1)
                        .filter(p => p === 1 || p === totalInputPages || Math.abs(p - activeInputPage) <= 1)
                        .reduce((acc, p, idx, arr) => {
                          if (idx > 0 && p - arr[idx - 1] > 1) {
                            acc.push(-1); // represent ellipsis
                          }
                          acc.push(p);
                          return acc;
                        }, [] as number[])
                        .map((p, idx) => {
                          if (p === -1) {
                            return (
                              <span key={`dots-input-${idx}`} className="px-3 py-1.5 text-xs font-black text-slate-300">
                                ...
                              </span>
                            );
                          }
                          return (
                            <button
                              key={`page-input-${p}`}
                              type="button"
                              onClick={() => setInputPage(p)}
                              className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all border ${
                                activeInputPage === p
                                  ? 'bg-rose-600 border-rose-600 text-white shadow-md shadow-rose-100'
                                  : 'bg-white border-slate-100 text-slate-500 hover:bg-slate-50'
                              }`}
                            >
                              {p}
                            </button>
                          );
                        })}
                      <button
                        type="button"
                        onClick={() => setInputPage(Math.min(totalInputPages, activeInputPage + 1))}
                        disabled={activeInputPage === totalInputPages}
                        className="p-2 rounded-xl border border-slate-100 text-slate-500 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
                      >
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        ) : activeSubTab === 'INSPEKSI' ? (
          <motion.div
            key="inspeksi-view"
            initial={{ opacity: 0, x: 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: -20 }}
            className="space-y-6"
          >
            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden min-h-[600px] flex flex-col">
              <div className="px-8 py-5 bg-white border-b border-slate-50 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                 <div className="flex bg-slate-100/50 p-1 rounded-xl border border-slate-100">
                    {['LOG', 'SUMMARY'].map(mode => (
                      <button 
                        key={mode}
                        onClick={() => setViewMode(mode as any)}
                        className={`px-6 py-2.5 text-[10px] font-black uppercase tracking-[0.2em] rounded-lg transition-all ${
                          viewMode === mode ? 'bg-white text-rose-600 shadow-sm' : 'text-slate-400 hover:text-slate-500'
                        }`}
                      >
                        {mode === 'LOG' ? 'Daftar Riwayat' : 'Stok Per Barang'}
                      </button>
                    ))}
                 </div>
                 <div className="flex items-center gap-2">
                    <div className="w-2 h-2 bg-rose-500 rounded-full animate-pulse" />
                    <span className="text-[10px] font-black text-slate-400 uppercase tracking-widest">{viewMode === 'LOG' ? 'Realtime Update' : 'Persediaan Retur'}</span>
                 </div>
              </div>

              <div className="flex-1 overflow-x-auto">
                {viewMode === 'LOG' ? (
                  <>
                    <table className="w-full text-left">
                      <thead>
                        <tr className="bg-slate-50/50 text-slate-400 text-[9px] uppercase font-black tracking-widest">
                          <th className="px-8 py-4">Informasi Waktu</th>
                          <th className="px-8 py-4">Detail SKU</th>
                          <th className="px-8 py-4">Ref Nota / SJ</th>
                          <th className="px-8 py-4">Keterangan</th>
                          <th className="px-8 py-4 text-center">Jumlah Item</th>
                          <th className="px-8 py-4"></th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50">
                        <AnimatePresence mode="popLayout">
                          {logs.length === 0 ? (
                            <tr>
                              <td colSpan={6} className="py-24 text-center">
                                <RotateCcw className="w-12 h-12 text-slate-100 mx-auto mb-4" />
                                <p className="text-xs font-black text-slate-300 uppercase tracking-widest">Belum ada data retur yang tercatat</p>
                              </td>
                            </tr>
                          ) : paginatedInspeksiLogs.map(log => (
                            <motion.tr key={log.id} layout initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="group hover:bg-slate-50/50 transition-colors">
                              <td className="px-8 py-6">
                                <div className="flex flex-col">
                                  <span className="text-[12px] font-black text-slate-900">{log.date}</span>
                                  <span className="text-[10px] text-slate-400 font-bold tabular-nums">
                                    {log.createdAt?.toDate?.()?.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' }) || '...'}
                                  </span>
                                </div>
                              </td>
                              <td className="px-8 py-6">
                                <div className="flex flex-col">
                                  <span className="text-[14px] font-bold font-mono text-[#3703ff] tracking-wider uppercase leading-none mb-1">#{log.skuId}</span>
                                  <span className="text-xs font-black text-slate-500 uppercase leading-tight">
                                    {skus.find(s => s.id === log.skuId)?.name || log.skuName}
                                  </span>
                                </div>
                              </td>
                              <td className="px-8 py-6">
                                <span className="text-[11px] font-black bg-rose-50 text-rose-700 px-2.5 py-1 rounded-lg border border-rose-100 uppercase tabular-nums">
                                  {log.receiptId}
                                </span>
                              </td>
                              <td className="px-8 py-6">
                                <p className="text-[11px] text-slate-400 font-bold italic line-clamp-2 max-w-[200px]">{log.reason || 'Tanpa keterangan'}</p>
                              </td>
                              <td className="px-8 py-6 text-center">
                                 <div className="flex flex-col items-center">
                                    <span className="text-[15px] font-black text-rose-600">+{log.quantity} <span className="text-[10px] opacity-60">PCS</span></span>
                                 </div>
                              </td>
                               <td className="px-8 py-6">
                                 <div className="flex items-center justify-end gap-3">
                                   {!(log as any).isAutoProcessed ? (
                                     <button
                                       onClick={() => {
                                         setInspectingItem(log);
                                         setInspectQuantity(log.quantity);
                                         setInspectionStep('CONDITION');
                                       }}
                                       className="flex items-center gap-2 px-4 py-2 bg-slate-900 text-white rounded-lg text-[10px] font-black uppercase tracking-widest hover:bg-black hover:scale-105 active:scale-95 transition-all shadow-sm"
                                     >
                                       <PackageCheck className="w-3.5 h-3.5" />
                                       Cek Produk
                                     </button>
                                   ) : (
                                     <div className="flex items-center gap-2 px-3 py-2 bg-rose-50 text-rose-500 rounded-lg text-[9px] font-black uppercase tracking-[0.15em] border border-rose-100 italic">
                                       <XCircle className="w-3 h-3" />
                                       Auto Broken
                                     </div>
                                   )}
                                   <button 
                                    onClick={() => handleDelete(log.id)}
                                    disabled={isDeleting === log.id}
                                    className={`p-2.5 transition-all rounded-xl border flex items-center justify-center ${
                                      confirmDeleteId === log.id 
                                        ? 'bg-rose-600 text-white border-rose-500 shadow-lg shadow-rose-100 scale-110' 
                                        : 'text-slate-400 hover:text-rose-600 hover:bg-rose-50 border-transparent hover:border-rose-100'
                                    }`}
                                    title={confirmDeleteId === log.id ? "Klik lagi untuk konfirmasi hapus" : "Hapus Log Retur"}
                                   >
                                      <Trash2 className="w-4 h-4" />
                                   </button>
                                 </div>
                              </td>
                            </motion.tr>
                          ))}
                        </AnimatePresence>
                      </tbody>
                    </table>

                    {/* Pagination Controls for Inspeksi Log */}
                    {totalInspeksiPages > 1 && (
                      <div className="px-8 py-5 border-t border-slate-50 flex flex-col sm:flex-row items-center justify-between gap-4 bg-white">
                        <p className="text-xs font-bold text-slate-400 uppercase tracking-widest">
                          Menampilkan <span className="text-slate-900 font-black tabular-nums">{Math.min(logs.length, (activeInspeksiPage - 1) * itemsPerPage + 1)}</span> - <span className="text-slate-900 font-black tabular-nums">{Math.min(logs.length, activeInspeksiPage * itemsPerPage)}</span> dari <span className="text-slate-900 font-black tabular-nums">{logs.length}</span> data
                        </p>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => setInspeksiPage(Math.max(1, activeInspeksiPage - 1))}
                            disabled={activeInspeksiPage === 1}
                            className="p-2 rounded-xl border border-slate-100 text-slate-500 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
                          >
                            <ChevronLeft className="w-4 h-4" />
                          </button>
                          {Array.from({ length: totalInspeksiPages }, (_, idx) => idx + 1)
                            .filter(p => p === 1 || p === totalInspeksiPages || Math.abs(p - activeInspeksiPage) <= 1)
                            .reduce((acc, p, idx, arr) => {
                              if (idx > 0 && p - arr[idx - 1] > 1) {
                                acc.push(-1); // represent ellipsis
                              }
                              acc.push(p);
                              return acc;
                            }, [] as number[])
                            .map((p, idx) => {
                              if (p === -1) {
                                  return (
                                    <span key={`dots-inspeksi-${idx}`} className="px-3 py-1.5 text-xs font-black text-slate-300">
                                      ...
                                    </span>
                                  );
                              }
                              return (
                                <button
                                  key={`page-inspeksi-${p}`}
                                  type="button"
                                  onClick={() => setInspeksiPage(p)}
                                  className={`px-3 py-1.5 rounded-xl text-xs font-black transition-all border ${
                                    activeInspeksiPage === p
                                      ? 'bg-rose-600 border-rose-600 text-white shadow-md shadow-rose-100'
                                      : 'bg-white border-slate-100 text-slate-500 hover:bg-slate-50'
                                  }`}
                                >
                                  {p}
                                </button>
                              );
                            })}
                          <button
                            type="button"
                            onClick={() => setInspeksiPage(Math.min(totalInspeksiPages, activeInspeksiPage + 1))}
                            disabled={activeInspeksiPage === totalInspeksiPages}
                            className="p-2 rounded-xl border border-slate-100 text-slate-500 hover:bg-slate-50 disabled:opacity-40 disabled:hover:bg-transparent transition-all"
                          >
                            <ChevronRight className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="p-8">
                    <table className="w-full text-left">
                      <thead>
                        <tr className="text-slate-400 text-[10px] uppercase font-black tracking-widest border-b border-slate-100">
                          <th className="px-6 py-4">Produk (Pending Cek)</th>
                          <th className="px-6 py-4 text-center">Frekuensi Retur</th>
                          <th className="px-6 py-4 text-right">Stok Per Barang (PCS)</th>
                          <th className="px-6 py-4"></th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-50">
                        {summaryData.length === 0 ? (
                          <tr>
                            <td colSpan={3} className="py-24 text-center">
                              <RotateCcw className="w-12 h-12 text-slate-100 mx-auto mb-4" />
                              <p className="text-xs font-black text-slate-300 uppercase tracking-widest">Belum ada data akumulasi</p>
                            </td>
                          </tr>
                        ) : summaryData.map(item => (
                          <tr key={item.internalId || item.skuId} className="hover:bg-slate-50 transition-colors group">
                            <td className="px-6 py-5">
                              <div className="flex flex-col">
                                <span className="text-[14px] font-bold font-mono text-[#3703ff] tracking-wider uppercase leading-none mb-1">#{item.skuId}</span>
                                <span className="text-xs font-black text-slate-500 uppercase group-hover:text-rose-600 transition-colors leading-tight">
                                  {item.skuName || skus.find(s => s.id === item.skuId)?.name}
                                </span>
                              </div>
                            </td>
                            <td className="px-6 py-5 text-center">
                               <span className="bg-slate-100 text-slate-500 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest">{item.count} Kali</span>
                            </td>
                            <td className="px-6 py-5 text-right font-black text-rose-600 text-xl tabular-nums tracking-tighter">+{item.totalQty}</td>
                            <td className="px-6 py-5">
                               <div className="flex justify-end">
                                 <button
                                   onClick={() => {
                                     setInspectingItem(item as any);
                                     setInspectQuantity(item.totalQty);
                                     setInspectionStep('QUANTITY');
                                   }}
                                    className="flex items-center gap-2 px-4 py-2 bg-rose-500 text-white rounded-lg text-[10px] font-black uppercase tracking-widest hover:bg-rose-600 hover:scale-105 active:scale-95 transition-all shadow-sm"
                                 >
                                   <PackageCheck className="w-3.5 h-3.5" />
                                   Cek Masal
                                 </button>
                               </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        ) : (
          <motion.div
            key="summary-stocks"
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden p-8"
          >
            <div className="flex items-center gap-4 mb-8">
              <div className={`${activeSubTab === 'HOLD' ? 'bg-amber-500' : 'bg-slate-900'} w-2 h-7 rounded-full`} />
              <div>
                <h2 className="text-2xl font-black text-slate-900 tracking-tight leading-none italic uppercase">
                  STOK {activeSubTab === 'HOLD' ? <span className="text-amber-500">HOLD</span> : <span className="text-slate-500">RUSAK</span>}
                </h2>
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-[0.2em] mt-1">{activeSubTab === 'HOLD' ? 'Tahan Stok Sementara' : 'Barang Rusak / Tidak Layak Jual'}</p>
              </div>
            </div>

            <table className="w-full text-left">
              <thead>
                <tr className="text-slate-400 text-[10px] uppercase font-black tracking-widest border-b border-slate-100">
                  <th className="px-6 py-4">Nama Produk</th>
                  <th className="px-6 py-4 text-right">Jumlah Stok</th>
                  <th className="px-6 py-4 w-32 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {skus
                  .filter(sku => (activeSubTab === 'HOLD' ? sku.holdStock : sku.brokenStock))
                  .length === 0 ? (
                  <tr>
                    <td colSpan={3} className="py-24 text-center">
                      {activeSubTab === 'HOLD' ? <PauseCircle className="w-12 h-12 text-slate-100 mx-auto mb-4" /> : <XCircle className="w-12 h-12 text-slate-100 mx-auto mb-4" />}
                      <p className="text-xs font-black text-slate-300 uppercase tracking-widest">Belum ada data stok {activeSubTab}</p>
                    </td>
                  </tr>
                ) : skus
                    .filter(sku => (activeSubTab === 'HOLD' ? sku.holdStock : sku.brokenStock))
                    .map(sku => (
                  <tr key={sku.id} className="hover:bg-slate-50 transition-colors group">
                    <td className="px-6 py-5">
                      <div className="flex flex-col">
                        <span className="text-[14px] font-bold font-mono text-[#3703ff] tracking-wider uppercase leading-none mb-1">#{sku.id}</span>
                        <span className="text-xs font-black text-slate-500 uppercase leading-tight">
                          {sku.name}
                        </span>
                      </div>
                    </td>
                    <td className={`px-6 py-5 text-right font-black text-2xl tabular-nums tracking-tighter ${activeSubTab === 'HOLD' ? 'text-amber-500' : 'text-slate-700'}`}>
                      {activeSubTab === 'HOLD' ? (sku.holdStock || 0).toLocaleString() : (sku.brokenStock || 0).toLocaleString()} <span className="text-xs opacity-50 font-sans tracking-normal ml-1">PCS</span>
                    </td>
                    <td className="px-6 py-5 text-right">
                       <div className="flex justify-end gap-2">
                         {activeSubTab === 'RUSAK' && (
                           <button
                            disabled={isProcessing}
                            onClick={() => {
                              setSkuAction({ sku, type: 'RUSAK_RELEASE' as any });
                              setActionQuantity(sku.brokenStock || 0);
                              setSelectedPcsPerCarton(sku.pcsPerCarton || 1);
                            }}
                            className="w-10 h-10 flex items-center justify-center rounded-2xl transition-all text-emerald-500 hover:bg-emerald-50"
                            title="Rilis ke Jual"
                           >
                              <RotateCcw className="w-5 h-5" />
                           </button>
                         )}
                         <button
                            disabled={isProcessing}
                            onClick={() => {
                              setSkuAction({ sku, type: activeSubTab as 'HOLD' | 'RUSAK' });
                              setActionQuantity(activeSubTab === 'HOLD' ? sku.holdStock || 0 : sku.brokenStock || 0);
                              setSelectedPcsPerCarton(sku.pcsPerCarton || 1);
                            }}
                            className={`w-10 h-10 flex items-center justify-center rounded-2xl transition-all ${activeSubTab === 'HOLD' ? 'text-emerald-500 hover:bg-emerald-50' : 'text-slate-300 hover:text-rose-500 hover:bg-rose-50'}`}
                            title={activeSubTab === 'HOLD' ? "Rilis ke Jual" : "Pemusnahan"}
                         >
                            {activeSubTab === 'HOLD' ? <RotateCcw className="w-5 h-5" /> : <Trash2 className="w-5 h-5" />}
                         </button>
                       </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Action Modal (Release/Dispose) */}
      <AnimatePresence>
        {skuAction && (
          <div className="fixed inset-0 z-[110] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }} 
              animate={{ opacity: 1 }} 
              exit={{ opacity: 0 }} 
              onClick={() => setSkuAction(null)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 10 }}
              className="bg-white w-full max-w-[280px] rounded-[2rem] shadow-2xl overflow-hidden relative z-10 p-6"
            >
              <div className="text-center space-y-3 mb-6">
                <div className={`mx-auto w-12 h-12 rounded-2xl flex items-center justify-center ${skuAction.type === 'HOLD' || (skuAction.type as string) === 'RUSAK_RELEASE' ? 'bg-emerald-100 text-emerald-600' : 'bg-rose-100 text-rose-600'}`}>
                  {skuAction.type === 'HOLD' || (skuAction.type as string) === 'RUSAK_RELEASE' ? <RotateCcw className="w-5 h-5" /> : <Trash2 className="w-5 h-5" />}
                </div>
                <div>
                  <h3 className="text-sm font-black uppercase tracking-tight italic leading-none">
                    {skuAction.type === 'HOLD' ? 'Rilis Stok Hold' : (skuAction.type as string) === 'RUSAK_RELEASE' ? 'Rilis Stok Rusak' : 'Musnahkan Stok'}
                  </h3>
                  <p className="text-[10px] font-bold text-slate-400 mt-1 uppercase line-clamp-1">{skuAction.sku.name}</p>
                </div>
              </div>

              <div className="space-y-5">
                 {/* PCS Per Carton Selection (Only if Releasing and multiple sizes exist) */}
                 {(skuAction.type === 'HOLD' || (skuAction.type as string) === 'RUSAK_RELEASE') && (
                   Object.keys(skuAction.sku.detailedStock || {}).length > 1 && (
                     <div className="space-y-1.5">
                       <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest block text-center">Pilih Isi Dus Tujuan</label>
                       <div className="flex flex-wrap justify-center gap-2">
                         {Object.keys(skuAction.sku.detailedStock || {}).sort((a, b) => Number(a) - Number(b)).map(size => (
                           <button
                             key={size}
                             onClick={() => setSelectedPcsPerCarton(Number(size))}
                             className={`px-3 py-2 rounded-xl text-[10px] font-black transition-all border ${
                               selectedPcsPerCarton === Number(size)
                                 ? 'bg-rose-500 text-white border-rose-500 shadow-sm'
                                 : 'bg-slate-50 text-slate-400 border-slate-100 hover:bg-slate-100'
                             }`}
                           >
                             Isi {size || 0}
                           </button>
                         ))}
                       </div>
                     </div>
                   )
                 )}
                 <div className="space-y-1.5">
                    <div className="relative">
                      <input 
                        type="number"
                        autoFocus
                        value={actionQuantity || ''}
                        onChange={(e) => {
                          const max = skuAction.type === 'HOLD' ? skuAction.sku.holdStock || 0 : skuAction.sku.brokenStock || 0;
                          setActionQuantity(Math.min(Number(e.target.value), max));
                        }}
                        className="w-full px-3 py-4 bg-slate-50 border border-slate-100 rounded-2xl focus:ring-4 transition-all font-black text-2xl text-slate-800 text-center tabular-nums outline-none"
                      />
                      <div className="absolute top-1.5 right-3 text-[8px] font-black text-slate-300 uppercase">QTY</div>
                    </div>
                    <p className="text-center text-[9px] font-black text-slate-300 uppercase">
                      Maksimal: {skuAction.type === 'HOLD' ? skuAction.sku.holdStock : skuAction.sku.brokenStock} PCS
                    </p>
                 </div>

                 <div className="flex gap-2">
                    <button 
                      onClick={() => setSkuAction(null)}
                      className="flex-1 py-3 bg-slate-100 text-slate-500 rounded-xl text-[10px] font-black uppercase tracking-widest hover:bg-slate-200 transition-all"
                    >
                      Batal
                    </button>
                    <button 
                      disabled={isProcessing || actionQuantity <= 0}
                      onClick={async () => {
                        if (!activeWarehouse) return;
                        setIsProcessing(true);
                        try {
                           if (skuAction.type === 'HOLD') {
                              await releaseFromHold({
                                skuId: skuAction.sku.id,
                                internalSkuId: skuAction.sku.internalId,
                                skuName: skuAction.sku.name,
                                warehouseId: activeWarehouse.id,
                                quantity: actionQuantity,
                                pcsPerCarton: selectedPcsPerCarton
                              });
                           } else if ((skuAction.type as string) === 'RUSAK_RELEASE') {
                              await releaseFromBroken({
                                skuId: skuAction.sku.id,
                                internalSkuId: skuAction.sku.internalId,
                                skuName: skuAction.sku.name,
                                warehouseId: activeWarehouse.id,
                                quantity: actionQuantity,
                                pcsPerCarton: selectedPcsPerCarton
                              });
                           } else {
                              await disposeBrokenStock({
                                skuId: skuAction.sku.id,
                                internalSkuId: skuAction.sku.internalId,
                                skuName: skuAction.sku.name,
                                warehouseId: activeWarehouse.id,
                                quantity: actionQuantity
                              });
                           }
                           setSkuAction(null);
                        } catch (err) {
                           console.error(err);
                           setError('Gagal memproses aksi stok.');
                        } finally {
                           setIsProcessing(false);
                        }
                      }}
                      className={`flex-1 py-3 text-white rounded-xl text-[10px] font-black uppercase tracking-widest shadow-lg transition-all active:scale-95 disabled:opacity-50 ${skuAction.type === 'HOLD' || (skuAction.type as string) === 'RUSAK_RELEASE' ? 'bg-emerald-600 hover:bg-emerald-700 shadow-emerald-100' : 'bg-rose-600 hover:bg-rose-700 shadow-rose-100'}`}
                    >
                      {isProcessing ? '...' : 'OK'}
                    </button>
                 </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Inspection Modal */}
      <AnimatePresence>
        {inspectingItem && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }} 
              animate={{ opacity: 1 }} 
              exit={{ opacity: 0 }} 
              onClick={() => setInspectingItem(null)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
              className="bg-white w-full max-w-lg rounded-3xl shadow-2xl overflow-hidden relative z-10"
            >
              <div className="bg-slate-900 p-8 text-white">
                <div className="flex items-start justify-between mb-4">
                  <div>
                    <span className="text-[10px] font-black uppercase tracking-[0.3em] text-slate-400">Pengecekan Barang</span>
                    <h3 className="text-2xl font-black italic uppercase tracking-tight mt-1">{inspectingItem.skuName}</h3>
                    <p className="text-xs font-bold text-slate-400 mt-1 uppercase tracking-widest">
                      {'receiptId' in inspectingItem ? (inspectingItem as any).receiptId : `Total Stok: ${(inspectingItem as any).totalQty} PCS`}
                    </p>
                  </div>
                  <PackageCheck className="w-12 h-12 text-rose-500 opacity-20" />
                </div>
              </div>

              <div className="p-8 space-y-8">
                {error && (
                  <motion.div 
                    initial={{ opacity: 0, scale: 0.9 }} 
                    animate={{ opacity: 1, scale: 1 }} 
                    className="bg-rose-50 border border-rose-100 p-4 rounded-xl flex items-center gap-3"
                  >
                    <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
                    <p className="text-[10px] font-bold text-rose-600 uppercase tracking-wide">{error}</p>
                  </motion.div>
                )}

                {inspectionStep === 'QUANTITY' && (
                  <div className="space-y-6">
                    <p className="text-center text-xs font-black uppercase tracking-[0.2em] text-slate-400">Pilih Jumlah yang akan dicek</p>
                    <div className="space-y-4">
                       <div className="relative">
                          <input
                            type="number"
                            value={inspectQuantity || ''}
                            onChange={(e) => setInspectQuantity(Math.min(Number(e.target.value), (inspectingItem as any).totalQty || (inspectingItem as any).quantity))}
                            className="w-full px-4 py-8 bg-slate-50 border border-slate-100 rounded-2xl focus:ring-4 focus:ring-rose-500/5 focus:border-rose-500 focus:bg-white transition-all font-black text-5xl text-rose-600 placeholder:text-slate-100 text-center tabular-nums outline-none"
                          />
                          <div className="absolute top-2 right-4 text-[10px] font-black text-slate-300 uppercase">Input Qty</div>
                       </div>
                       <div className="flex gap-2">
                          {[0.25, 0.5, 0.75, 1].map(ratio => {
                             const total = (inspectingItem as any).totalQty || (inspectingItem as any).quantity;
                             const val = Math.floor(total * ratio);
                             return (
                               <button 
                                 key={ratio}
                                 onClick={() => setInspectQuantity(val)}
                                 className="flex-1 py-3 bg-slate-50 text-slate-400 rounded-xl text-[10px] font-black uppercase hover:bg-slate-100 hover:text-slate-600 transition-all"
                               >
                                 {ratio * 100}% ({val})
                               </button>
                             )
                          })}
                       </div>
                       <button
                         onClick={() => setInspectionStep('CONDITION')}
                         disabled={inspectQuantity <= 0}
                         className="w-full bg-slate-900 text-white font-black py-4 rounded-xl text-[11px] uppercase tracking-widest shadow-xl active:scale-[0.98] transition-all disabled:opacity-50"
                       >
                         Lanjut Pengecekan
                       </button>
                    </div>
                  </div>
                )}

                {inspectionStep === 'CONDITION' && (
                  <div className="space-y-6">
                    <p className="text-center text-xs font-black uppercase tracking-[0.2em] text-slate-400">Bagaimana kondisi barang?</p>
                    <div className="grid grid-cols-2 gap-4">
                      <button
                        onClick={() => {
                          setSelectedCondition('BAGUS');
                          setInspectionStep('TARGET');
                        }}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-emerald-500 hover:bg-emerald-50 transition-all text-slate-600 hover:text-emerald-700 disabled:opacity-50"
                      >
                        <CheckCircle2 className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest">Bagus</span>
                      </button>
                      <button
                        onClick={() => {
                          setSelectedCondition('RUSAK');
                          setInspectionStep('REPAIR');
                        }}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-rose-500 hover:bg-rose-50 transition-all text-slate-600 hover:text-rose-700 disabled:opacity-50"
                      >
                        <XCircle className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest">Rusak</span>
                      </button>
                    </div>
                  </div>
                )}

                {inspectionStep === 'REPAIR' && (
                  <div className="space-y-6">
                    <p className="text-center text-xs font-black uppercase tracking-[0.2em] text-slate-400">Apakah barang bisa diperbaiki?</p>
                    <div className="grid grid-cols-2 gap-4">
                      <button
                        onClick={() => {
                          setIsRepairable(true);
                          setInspectionStep('TARGET');
                        }}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-emerald-500 hover:bg-emerald-50 transition-all text-slate-600 hover:text-emerald-700 disabled:opacity-50"
                      >
                        <Wrench className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest">Bisa Diperbaiki</span>
                      </button>
                      <button
                        onClick={() => {
                          setIsRepairable(false);
                          handlePerformInspection('RUSAK');
                        }}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-slate-500 hover:bg-slate-50 transition-all text-slate-600 hover:text-slate-900 disabled:opacity-50"
                      >
                        <XCircle className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest">Tidak Bisa</span>
                      </button>
                    </div>
                  </div>
                )}

                {inspectionStep === 'TARGET' && (
                  <div className="space-y-6">
                    <p className="text-center text-xs font-black uppercase tracking-[0.2em] text-slate-400">Pindahkan stok ke mana?</p>
                    <div className="grid grid-cols-2 gap-4">
                      <button
                        onClick={() => handlePerformInspection('JUAL')}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-emerald-500 hover:bg-emerald-50 transition-all text-slate-600 hover:text-emerald-700 disabled:opacity-50"
                      >
                        <RotateCcw className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest text-center">Stok Penjualan</span>
                      </button>
                      <button
                        onClick={() => handlePerformInspection('HOLD')}
                        disabled={isProcessing}
                        className="flex flex-col items-center gap-4 p-6 rounded-2xl border-2 border-slate-100 hover:border-amber-500 hover:bg-amber-50 transition-all text-slate-600 hover:text-amber-700 disabled:opacity-50"
                      >
                        <PauseCircle className="w-10 h-10" />
                        <span className="text-xs font-black uppercase tracking-widest text-center">Simpan (Hold)</span>
                      </button>
                    </div>
                  </div>
                )}

                <button
                  onClick={() => setInspectingItem(null)}
                  className="w-full py-4 text-[10px] font-black uppercase tracking-[0.3em] text-slate-300 hover:text-slate-400 transition-colors"
                >
                  Batal / Tutup
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};

export default DataRetur;
