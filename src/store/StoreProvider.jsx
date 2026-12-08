import { useCallback, useEffect, useMemo, useState } from 'react';
import { StoreContext } from './contexts.js';
import { STORAGE_KEYS } from './constants.js';
import { load, uid, formatBytes, extOf } from './utils.js';

import { EmployeeAPI, DocumentAPI, ClientAPI, CaseAPI } from '../services/api.js';

// Bersihkan pesan dan notifikasi demo satu kali sebelum React dirender.
const CLEANUP_VERSION = '2026-11-23-v3';

if (typeof window !== 'undefined') {
  try {
    if (window.localStorage.getItem('noffice.seedCleanupVersion') !== CLEANUP_VERSION) {
      window.localStorage.removeItem(STORAGE_KEYS.messages);
      window.localStorage.removeItem(STORAGE_KEYS.notificationItems);
      window.localStorage.removeItem(STORAGE_KEYS.account);
      window.localStorage.removeItem('noffice_auth_token');
      window.localStorage.removeItem('noffice.auth');
      window.localStorage.setItem('noffice.seedCleanupVersion', CLEANUP_VERSION);
    }
  } catch (err) {
    console.warn('Gagal membersihkan penyimpanan demo lokal:', err);
  }
}

export function StoreProvider({ children }) {
  const [documents, setDocuments] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [clients, setClients] = useState([]);
  const [cases, setCases] = useState([]);
  const [messages, setMessages] = useState(() => {
    const loaded = load(STORAGE_KEYS.messages, []);
    return Array.isArray(loaded) ? loaded : [];
  });
  
  // Load data from backend on mount
  useEffect(() => {
    async function fetchInitialData() {
      try {
        const docs = await DocumentAPI.getAll();
        const emps = await EmployeeAPI.getAll();
        const cls = await ClientAPI.getAll();
        const cs = await CaseAPI.getAll();
        setDocuments(Array.isArray(docs) ? docs : []);
        setEmployees(Array.isArray(emps) ? emps : []);
        setClients(Array.isArray(cls) ? cls : []);
        setCases(Array.isArray(cs) ? cs : []);
      } catch (err) {
        console.error("Failed to fetch data from backend", err);
      }
    }
    fetchInitialData();
  }, []);
  const [account, setAccount] = useState(() =>
    load(STORAGE_KEYS.account, {
      firstName: '',
      lastName: '',
      email: '',
      department: '',
    })
  );
  const [notifications, setNotifications] = useState(() =>
    load(STORAGE_KEYS.notifications, {
      emailNotif: true,
      docApprovals: true,
      newSubmissions: true,
      systemAlerts: true,
      weeklyDigest: false,
    })
  );
  const [appearance, setAppearance] = useState(() =>
    load(STORAGE_KEYS.appearance, { density: 'comfortable', reducedMotion: false, theme: null })
  );
  const [security, setSecurity] = useState(() =>
    load(STORAGE_KEYS.security, { twoFactor: true, keepSession: true, changedAt: null })
  );
  const [language, setLanguage] = useState(() => load(STORAGE_KEYS.language, 'en'));

  // Real notification feed
  const [notificationItems, setNotificationItems] = useState(() => {
    const loaded = load(STORAGE_KEYS.notificationItems, []);
    return Array.isArray(loaded) ? loaded : [];
  });
  // General org/settings
  const [general, setGeneral] = useState(() =>
    load(STORAGE_KEYS.general, {
      companyName: 'Noffice',
      companyLogo: null,
      defaultLanguage: 'en',
      timezone: 'Asia/Jakarta',
      dateFormat: 'DD/MM/YYYY',
      storageLimitGB: 50,
      // Kustomisasi Nomor Akta
      aktaFormat: 'No. {no}/{bulanRomawi}/{tahun}',
      // Kustomisasi Tanda Terima
      receiptSubtitle: 'Pejabat Pembuat Akta Tanah (PPAT) & Notaris Resmi',
      receiptAddress: 'Jln. Utama Perkantoran No. 88 | Telp/WA: (021) 555-8899 | Email: info@noffice-notary.id',
    })
  );

  useEffect(() => localStorage.setItem(STORAGE_KEYS.messages, JSON.stringify(messages)), [messages]);
  useEffect(() => localStorage.setItem(STORAGE_KEYS.account, JSON.stringify(account)), [account]);
  useEffect(
    () => localStorage.setItem(STORAGE_KEYS.notifications, JSON.stringify(notifications)),
    [notifications]
  );
  useEffect(() => localStorage.setItem(STORAGE_KEYS.appearance, JSON.stringify(appearance)), [appearance]);
  useEffect(() => localStorage.setItem(STORAGE_KEYS.security, JSON.stringify(security)), [security]);
  useEffect(() => localStorage.setItem(STORAGE_KEYS.language, JSON.stringify(language)), [language]);
  useEffect(
    () => localStorage.setItem(STORAGE_KEYS.notificationItems, JSON.stringify(notificationItems)),
    [notificationItems]
  );
  useEffect(() => localStorage.setItem(STORAGE_KEYS.general, JSON.stringify(general)), [general]);

  // Documents
  const addDocuments = useCallback(async (items) => {
    const now = Date.now();
    const created = [];
    
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      const f = item.file;
      const name = (item.name && item.name.trim()) || (f ? f.name : 'Dokumen');

      let fileData = item.fileData || null;
      if (!fileData && f && typeof FileReader !== 'undefined') {
        try {
          fileData = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.readAsDataURL(f);
            reader.onload = () => resolve(reader.result);
            reader.onerror = (err) => reject(err);
          });
        } catch (e) {
          console.error('Failed to read file as Base64', e);
        }
      }
      
      const rawSize = f ? f.size : (fileData ? Math.round(fileData.length * 0.75) : 1024);
      const fileExt = item.type || (f ? extOf(f.name) : extOf(name) || 'jpg');
      const mime = item.mimeType || (f && f.type) || (fileExt === 'jpg' || fileExt === 'jpeg' ? 'image/jpeg' : 'application/octet-stream');

      const doc = {
        id: uid() + idx,
        title: name,
        description: item.description || '',
        category: item.category || 'Dokumen Klien',
        author: account.firstName ? `${account.firstName} ${account.lastName}`.trim() : 'Staff Notaris',
        size: formatBytes(rawSize),
        sizeBytes: rawSize,
        date: new Date(now - idx * 1000).toLocaleDateString(undefined, {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
        }),
        dateTs: now - idx * 1000,
        status: item.status || 'pending',
        type: fileExt,
        dept: item.category || account.department || 'General',
        isTrashed: false,
        trashedAt: null,
        trashedBy: null,
        fileData,
        originalFilename: (f && f.name) || name,
        mimeType: mime,
        clientId: item.clientId || null,
        caseId: item.caseId || null,
        aktaNumber: item.aktaNumber || null,
        ocrContent: item.ocrContent || null,
      };
      
      try {
        const res = await DocumentAPI.create(doc);
        if (res && res.storedFilename) {
          doc.storedFilename = res.storedFilename;
        }
        if (res && res.ocrContent) {
          doc.ocrContent = res.ocrContent;
        }
        // Jangan simpan base64 string raksasa di state React setelah terkirim ke server
        delete doc.fileData;
        created.push(doc);
      } catch (err) {
        console.error("Failed to create document", err);
      }
    }
    
    setDocuments((d) => [...created, ...d]);
    if (created.length > 0) {
      setNotificationItems((items) => [
        {
          id: 'notif-' + uid(),
          type: 'submission',
          title: 'New Document Submission',
          message: `${created[0].author || 'You'} submitted "${created[0].title}" and it is awaiting review.`,
          dateTs: now,
          read: false,
          approval: true,
          route: '/documents',
        },
        ...(items || []),
      ]);
    }
    return created;
  }, [account]);

  // Soft delete: moves a document to the Trash in DB.
  const deleteDocument = useCallback(async (id) => {
    const who = account.firstName ? `${account.firstName} ${account.lastName}`.trim() : 'You';
    setDocuments((d) =>
      d.map((doc) =>
        doc.id === id ? { ...doc, isTrashed: true, trashedAt: new Date().toISOString(), trashedBy: who } : doc
      )
    );
    try {
      await DocumentAPI.softDelete(id, who);
    } catch (err) {
      console.error('Failed to soft delete document', err);
    }
  }, [account]);

  // Restore: brings a trashed document back to its previous category.
  const restoreDocument = useCallback(async (id) => {
    setDocuments((d) =>
      d.map((doc) =>
        doc.id === id ? { ...doc, isTrashed: false, trashedAt: null, trashedBy: null } : doc
      )
    );
    try {
      await DocumentAPI.restore(id);
    } catch (err) {
      console.error('Failed to restore document', err);
    }
  }, []);

  // Permanent delete: really removes the document data from DB.
  const deleteDocumentPermanently = useCallback(async (id, userRole) => {
    setDocuments((d) => d.filter((doc) => doc.id !== id));
    try {
      await DocumentAPI.deletePermanently(id, userRole);
    } catch (err) {
      console.error('Failed to permanently delete document', err);
    }
  }, []);

  // Empty the Trash: only removes documents that are currently in the Trash in DB.
  const emptyTrash = useCallback(async (userRole) => {
    setDocuments((d) => d.filter((doc) => !doc.isTrashed));
    try {
      await DocumentAPI.emptyTrash(userRole);
    } catch (err) {
      console.error('Failed to empty trash', err);
    }
  }, []);

  const updateDocument = useCallback((id, patch) => {
    setDocuments((d) => d.map((doc) => (doc.id === id ? { ...doc, ...patch } : doc)));
  }, []);

  // Update status dokumen (approve/decline) dan persist ke backend.
  // Local state di-update optimistically; jika backend gagal, dikembalikan ke
  // status sebelumnya agar UI tetap sinkron dengan penyimpanan.
  const updateDocumentStatus = useCallback(async (id, status, userId) => {
    let prevStatus = null;
    setDocuments((d) =>
      d.map((doc) => (doc.id === id ? ((prevStatus = doc.status), { ...doc, status }) : doc))
    );
    try {
      const result = await DocumentAPI.updateStatus(id, status, userId);
      if (!result.success) {
        throw new Error(result.message || 'Failed to update status');
      }
      return true;
    } catch (err) {
      console.error('Failed to persist document status', err);
      setDocuments((d) =>
        d.map((doc) => (doc.id === id ? { ...doc, status: prevStatus } : doc))
      );
      return false;
    }
  }, []);

  // Employees
  const addEmployee = useCallback(async (data) => {
    const emp = {
      id: uid(),
      dateJoined: new Date().toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }),
      dateJoinedTs: Date.now(),
      ...data,
    };

    try {
      const result = await EmployeeAPI.create(emp);

      if (!result?.success) {
        throw new Error(result?.message || 'Gagal menyimpan karyawan.');
      }

      const savedEmployee = {
        ...emp,
        id: result.id || emp.id,
      };

      setEmployees((employees) => [...employees, savedEmployee]);

      setNotificationItems((items) => [
        {
          id: 'notif-' + uid(),
          type: 'employee',
          title: 'New Employee Onboarded',
          message: `${data.firstName || ''} ${data.lastName || ''} joined as ${data.role || 'a team member'}.`,
          dateTs: Date.now(),
          read: false,
          route: '/employees',
        },
        ...(items || []),
      ]);

      return savedEmployee;
    } catch (err) {
      console.error('Failed to create employee:', err);
      throw err;
    }
  }, []);

  const updateEmployee = useCallback(async (id, data) => {
    try {
      const result = await EmployeeAPI.update(id, data);

      if (!result?.success) {
        throw new Error(result?.message || 'Gagal memperbarui karyawan.');
      }

      setEmployees((employees) =>
        employees.map((emp) => (
          emp.id === id ? { ...emp, ...data } : emp
        ))
      );

      return true;
    } catch (err) {
      console.error('Failed to update employee:', err);
      return false;
    }
  }, []);

  const deleteEmployee = useCallback(async (id) => {
    try {
      const result = await EmployeeAPI.delete(id);

      if (!result?.success) {
        throw new Error(result?.message || 'Gagal menghapus karyawan.');
      }

      setEmployees((employees) =>
        employees.filter((emp) => emp.id !== id)
      );

      return true;
    } catch (err) {
      console.error('Failed to delete employee:', err);
      return false;
    }
  }, []);

  // Messages / Inbox
  const addMessage = useCallback((data) => {
    const msg = {
      id: uid(),
      sender: account.firstName ? `${account.firstName} ${account.lastName}`.trim() : 'You',
      cat: 'Message',
      subject: data.subject,
      preview: data.message.slice(0, 70),
      body: data.message,
      time: new Date().toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }),
      dateTs: Date.now(),
      recipient: data.recipient,
    };
    setMessages((m) => [msg, ...m]);
    setNotificationItems((items) => [
      {
        id: 'notif-' + uid(),
        type: 'message',
        title: 'Unread Message in Inbox',
        message: `${msg.sender} sent "${msg.subject}".`,
        dateTs: Date.now(),
        read: false,
        route: '/notifications',
      },
      ...(items || []),
    ]);
    return msg;
  }, [account]);

  const deleteMessage = useCallback((id) => {
    setMessages((m) => m.filter((msg) => msg.id !== id));
  }, []);

  // Notifications
  const markNotificationRead = useCallback((id) => {
    setNotificationItems((items) =>
      (items || []).map((n) => (n.id === id ? { ...n, read: true } : n))
    );
  }, []);

  const markAllNotificationsRead = useCallback(() => {
    setNotificationItems((items) => (items || []).map((n) => ({ ...n, read: true })));
  }, []);

  const addNotification = useCallback((n) => {
    setNotificationItems((items) => [
      { id: 'notif-' + uid(), dateTs: Date.now(), read: false, approval: false, ...n },
      ...(items || []),
    ]);
  }, []);




  // Submissions derived from documents (trashed documents are excluded).
  const submissions = useMemo(
    () =>
      (Array.isArray(documents) ? documents : [])
        .filter((d) => !d.isTrashed)
        .map((d, i) => ({
          id: `SUB-${(1082 - i + 10000) % 10000}`,
          empId: d.id,
          name: d.author,
          dept: d.dept,
          doc: d.title,
          subId: d.id,
          date: d.date,
          dateTs: d.dateTs,
          status: d.status,
          size: d.size,
        })),
    [documents]
  );

  // Clients Handlers
  const addClient = useCallback(async (data) => {
    const newClient = {
      id: 'c-' + uid(),
      createdAt: new Date().toISOString().split('T')[0],
      ...data
    };
    try {
      await ClientAPI.create(newClient);
      setClients((prev) => [newClient, ...prev]);

      // Jika ada lampiran foto/scan KTP, otomatis simpan ke arsip Dokumen Klien!
      if (data.ktpImage) {
        const safeName = (data.name || 'Klien').trim().replace(/[^a-zA-Z0-9]/g, '_');
        await addDocuments([{
          name: `Scan_KTP_${safeName}_${data.nik || 'NIK'}.jpg`,
          category: 'Dokumen Klien',
          description: `Berkas KTP resmi hasil pemindaian Smart Scanner untuk ${data.name || 'Klien'} (NIK: ${data.nik || '-'}). Otomatis diarsipkan ke sistem.`,
          fileData: data.ktpImage,
          type: 'jpg',
          mimeType: 'image/jpeg',
          clientId: newClient.id,
          status: 'approved',
          ocrContent: `REPUBLIK INDONESIA - KARTU TANDA PENDUDUK (KTP)\nNIK: ${data.nik || ''}\nNama: ${data.name || ''}\nTanggal Lahir: ${data.birthdate || ''}\nAlamat: ${data.address || ''}\nPekerjaan: ${data.job || ''}`,
        }]);
      }

      return newClient;
    } catch (err) {
      console.error('Failed to create client', err);
      return null;
    }
  }, [addDocuments]);

  const updateClient = useCallback(async (id, data) => {
    try {
      await ClientAPI.update(id, data);
      setClients((prev) => prev.map((c) => (c.id === id ? { ...c, ...data } : c)));

      // Jika ada update foto KTP baru, arsipkan juga ke dokumen
      if (data.ktpImage && data.isNewKtpScan) {
        const safeName = (data.name || 'Klien').trim().replace(/[^a-zA-Z0-9]/g, '_');
        await addDocuments([{
          name: `Scan_KTP_${safeName}_${data.nik || 'NIK'}.jpg`,
          category: 'Dokumen Klien',
          description: `Berkas KTP hasil pembaruan untuk ${data.name || 'Klien'} (NIK: ${data.nik || '-'}).`,
          fileData: data.ktpImage,
          type: 'jpg',
          mimeType: 'image/jpeg',
          clientId: id,
          status: 'approved',
          ocrContent: `REPUBLIK INDONESIA - KARTU TANDA PENDUDUK (KTP)\nNIK: ${data.nik || ''}\nNama: ${data.name || ''}\nTanggal Lahir: ${data.birthdate || ''}\nAlamat: ${data.address || ''}\nPekerjaan: ${data.job || ''}`,
        }]);
      }

      return true;
    } catch (err) {
      console.error('Failed to update client', err);
      return false;
    }
  }, [addDocuments]);

  const deleteClient = useCallback(async (id) => {
    try {
      await ClientAPI.delete(id);
      setClients((prev) => prev.filter((c) => c.id !== id));
      return true;
    } catch (err) {
      console.error('Failed to delete client', err);
      return false;
    }
  }, []);

  // Cases Handlers
  const addCase = useCallback(async (data, checklistItems = []) => {
    const autoNumber = `KASUS/${new Date().getFullYear()}/${(new Date().getMonth() + 1).toString().padStart(2, '0')}/${(cases.length + 1).toString().padStart(3, '0')}`;
    const newCase = {
      id: 'kasus-' + Date.now(),
      status: 'berkas_masuk',
      createdAt: new Date().toISOString().split('T')[0],
      landAddress: '',
      ...data,
      // Computed fields: override raw data dengan versi yang sudah diproses
      caseNumber: data.caseNumber?.trim() || autoNumber,
      aktaNumber: data.aktaNumber?.trim() || '',
      checklist: checklistItems.map((item, idx) => ({
        id: 'chk-' + uid() + idx,
        itemName: typeof item === 'string' ? item : item.itemName,
        isChecked: 0
      }))
    };
    try {
      await CaseAPI.create(newCase);
      setCases((prev) => [newCase, ...prev]);
      return newCase;
    } catch (err) {
      console.error('Failed to create case', err);
      return null;
    }
  }, [cases.length]);

  const updateCaseStatus = useCallback(async (id, status, changedBy) => {
    try {
      const res = await CaseAPI.updateStatus(id, status, changedBy || 'Sistem');
      if (res && res.success) {
        setCases((prev) => prev.map((c) => (c.id === id ? { ...c, status } : c)));
        return true;
      }
      return false;
    } catch (err) {
      console.error('Failed to update case status', err);
      return false;
    }
  }, []);

  const fetchCaseLogs = useCallback(async (caseId) => {
    try {
      const logs = await CaseAPI.getLogs(caseId);
      return Array.isArray(logs) ? logs : [];
    } catch (err) {
      console.error('Failed to fetch case logs', err);
      return [];
    }
  }, []);


  const updateCaseDetails = useCallback(async (id, details) => {
    try {
      await CaseAPI.updateDetails(id, details);
      setCases((prev) => prev.map((c) => (c.id === id ? { ...c, ...details } : c)));
      return true;
    } catch (err) {
      console.error('Failed to update case details', err);
      return false;
    }
  }, []);

  const toggleChecklistItem = useCallback(async (caseId, itemId, isChecked) => {
    try {
      await CaseAPI.toggleChecklist(caseId, itemId, isChecked);
      setCases((prev) =>
        prev.map((c) => {
          if (c.id !== caseId) return c;
          const updatedChecklist = (c.checklist || []).map((i) =>
            i.id === itemId ? { ...i, isChecked: isChecked ? 1 : 0 } : i
          );
          return { ...c, checklist: updatedChecklist };
        })
      );
      return true;
    } catch (err) {
      console.error('Failed to toggle checklist item', err);
      return false;
    }
  }, []);

  const generateAktaNumber = useCallback(async (caseId, userRole, serviceType) => {
    try {
      const aktaFormat = general?.aktaFormat || 'No. {no}/{bulanRomawi}/{tahun}';
      const res = await CaseAPI.generateAktaNumber(caseId, userRole, aktaFormat, serviceType);
      if (res && res.success && res.aktaNumber) {
        setCases((prev) =>
          prev.map((c) => (c.id === caseId ? { ...c, aktaNumber: res.aktaNumber, status: 'draft' } : c))
        );
        return res.aktaNumber;
      }
      return null;
    } catch (err) {
      console.error('Failed to generate akta number', err);
      return null;
    }
  }, [general]);

  const totals = useMemo(() => {
    const docList = Array.isArray(documents) ? documents : [];
    const empList = Array.isArray(employees) ? employees : [];
    const clientList = Array.isArray(clients) ? clients : [];
    const caseList = Array.isArray(cases) ? cases : [];
    const active = docList.filter((d) => !d.isTrashed);
    return {
      totalDocuments: active.length,
      pendingApprovals: active.filter((d) => d.status === 'pending').length,
      activeEmployees: empList.filter((e) => (e.status || '').toLowerCase() === 'active').length,
      storageBytes: active.reduce((s, d) => s + (d.sizeBytes || 0), 0),
      reports: active.length,
      totalClients: clientList.length,
      totalCases: caseList.length,
      activeCases: caseList.filter((c) => c.status !== 'selesai' && c.status !== 'arsip' && c.status !== 'rejected').length,
    };
  }, [documents, employees, clients, cases]);

  const value = {
    documents,
    employees,
    clients,
    cases,
    messages,
    submissions,
    account,
    notifications,
    notificationItems: notificationItems || [],
    general,
    appearance,
    security,
    totals,
    language,
    addDocuments,
    deleteDocument,
    updateDocument,
    updateDocumentStatus,
    restoreDocument,
    deleteDocumentPermanently,
    emptyTrash,
    addEmployee,
    updateEmployee,
    deleteEmployee,
    addClient,
    updateClient,
    deleteClient,
    addCase,
    updateCaseStatus,
    updateCaseDetails,
    toggleChecklistItem,
    generateAktaNumber,
    fetchCaseLogs,
    addMessage,
    deleteMessage,
    markNotificationRead,
    markAllNotificationsRead,
    addNotification,
    setAccount,
    setNotifications,
    setAppearance,
    setSecurity,
    setLanguage,
    setGeneral,
  };

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}