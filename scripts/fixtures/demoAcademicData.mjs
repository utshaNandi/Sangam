/**
 * Synthetic Academic Fixtures for Isolated Local Emulator Demo Mode (`demo-sangam-local`).
 *
 * SECURITY:
 * - Zero real names, emails, UIDs, passwords, institutions, tokens, or production records.
 * - Uses reserved RFC 2606 `.example.edu` domain and synthetic institution `DEMO_INST`.
 * - Credentials below are strictly for local Firebase Auth Emulator use on 127.0.0.1:9099.
 */

export const DEMO_INSTITUTION = 'DEMO_INST';
export const DEMO_DEFAULT_PASSWORD = 'DemoLocal#2026!';

export const DEMO_DEPARTMENTS = Object.freeze([
  'Computer Science',
  'Electronics & Communication'
]);

export const DEMO_ACADEMIC_YEARS = Object.freeze([
  '2nd Year',
  '3rd Year'
]);

export const DEMO_SECTIONS = Object.freeze([
  'Sec A',
  'Sec B'
]);

/**
 * 18 emulator-only authentication accounts:
 * - 1 Director
 * - 3 Faculty (2 allocated + 1 empty/unallocated for empty-state testing; 1 Drive connected, 1 disconnected)
 * - 12 Students across CS 2nd Yr Sec A, CS 2nd Yr Sec B, and CS 3rd Yr Sec A
 * - 1 Pending approval student
 * - 1 Pending approval faculty
 */
export const DEMO_ACCOUNTS = Object.freeze([
  {
    uid: 'demo-dir-001',
    email: 'director@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Dr. Demo Director',
    role: 'director',
    status: 'active',
    department: 'Administration',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-fac-001',
    email: 'ananya.demo@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Prof. Ananya Demo',
    role: 'faculty',
    status: 'active',
    department: 'Computer Science',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-fac-002',
    email: 'rohit.demo@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Prof. Rohit Demo',
    role: 'faculty',
    status: 'active',
    department: 'Computer Science',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-fac-003',
    email: 'meera.demo@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Prof. Meera Demo',
    role: 'faculty',
    status: 'active',
    department: 'Electronics & Communication',
    institution: DEMO_INSTITUTION
  },
  // CS 2nd Year — Sec A (4 students)
  {
    uid: 'demo-stu-001',
    email: 'student01@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Aarav Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-002',
    email: 'student02@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Diya Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-003',
    email: 'student03@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Kabir Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-004',
    email: 'student04@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Nisha Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  // CS 2nd Year — Sec B (4 students)
  {
    uid: 'demo-stu-005',
    email: 'student05@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Rohan Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-006',
    email: 'student06@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Priya Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-007',
    email: 'student07@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Vikram Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-008',
    email: 'student08@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Tara Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec B',
    institution: DEMO_INSTITUTION
  },
  // CS 3rd Year — Sec A (4 students)
  {
    uid: 'demo-stu-009',
    email: 'student09@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Ishaan Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '3rd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-010',
    email: 'student10@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Sneha Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '3rd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-011',
    email: 'student11@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Arjun Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '3rd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-stu-012',
    email: 'student12@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Kavya Sample',
    role: 'student',
    status: 'active',
    department: 'Computer Science',
    year: '3rd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  // Pending approvals
  {
    uid: 'demo-pend-stu-001',
    email: 'pending.student@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Pending Student Demo',
    role: 'student',
    status: 'pending_approval',
    department: 'Computer Science',
    year: '2nd Year',
    section: 'Sec A',
    institution: DEMO_INSTITUTION
  },
  {
    uid: 'demo-pend-fac-001',
    email: 'pending.faculty@sangam-demo.example.edu',
    password: DEMO_DEFAULT_PASSWORD,
    name: 'Pending Faculty Demo',
    role: 'faculty',
    status: 'pending_approval',
    department: 'Computer Science',
    institution: DEMO_INSTITUTION
  }
]);

function isoDaysOffset(baseDate, daysOffset, hourUtc = 9) {
  const d = new Date(baseDate.getTime());
  d.setUTCDate(d.getUTCDate() + daysOffset);
  d.setUTCHours(hourUtc, 0, 0, 0);
  return d.toISOString();
}

function dateYmdOffset(baseDate, daysOffset) {
  return isoDaysOffset(baseDate, daysOffset).slice(0, 10);
}

/**
 * Builds the complete, schema-valid synthetic Firestore dataset with relative dates
 * and stable deterministic document IDs.
 *
 * @param {{ now?: Date }} [options]
 * @returns {{ collections: Record<string, Array<{ id: string, data: object }>>, summary: Record<string, number> }}
 */
export function buildDemoDataset({ now = new Date() } = {}) {
  const createdAtBase = isoDaysOffset(now, -30, 8);
  const recentIso = isoDaysOffset(now, -1, 10);
  const todayIso = isoDaysOffset(now, 0, 9);

  // 1. users (strictly matches firestore.rules isValidUserSchema allowed fields)
  const users = DEMO_ACCOUNTS.map((acct) => {
    const doc = {
      uid: acct.uid,
      email: acct.email,
      name: acct.name,
      role: acct.role,
      status: acct.status,
      createdAt: createdAtBase,
      department: acct.department,
      institution: acct.institution
    };
    if (acct.year) doc.year = acct.year;
    if (acct.section) doc.section = acct.section;
    return { id: acct.uid, data: doc };
  });

  // 2. authorized_staff & authorized_roles (active staff only — pending faculty excluded!)
  const activeStaff = DEMO_ACCOUNTS.filter(
    (a) => (a.role === 'director' || a.role === 'faculty') && a.status === 'active'
  );
  const authorized_staff = activeStaff.map((a) => ({
    id: a.email.toLowerCase(),
    data: {
      role: a.role,
      authorized: true
    }
  }));
  const authorized_roles = activeStaff.map((a) => ({
    id: a.email.toLowerCase(),
    data: {
      role: a.role,
      authorized: true
    }
  }));

  // 3. teacher_allocations (ID strictly matches ${teacherUid}_${department}_${year}_${section})
  const allocationDefs = [
    { teacherUid: 'demo-fac-001', department: 'Computer Science', year: '2nd Year', section: 'Sec A' },
    { teacherUid: 'demo-fac-001', department: 'Computer Science', year: '2nd Year', section: 'Sec B' },
    { teacherUid: 'demo-fac-002', department: 'Computer Science', year: '3rd Year', section: 'Sec A' }
    // demo-fac-003 intentionally has ZERO allocations to test empty/unallocated faculty states
  ];
  const teacher_allocations = allocationDefs.map((alloc) => ({
    id: `${alloc.teacherUid}_${alloc.department}_${alloc.year}_${alloc.section}`,
    data: {
      teacherUid: alloc.teacherUid,
      institution: DEMO_INSTITUTION,
      department: alloc.department,
      year: alloc.year,
      section: alloc.section,
      authorized: true,
      createdAt: createdAtBase,
      createdBy: 'demo-dir-001'
    }
  }));

  // 4. subjects
  const subjects = [
    {
      id: 'sub_demo_cs201',
      data: {
        id: 'sub_demo_cs201',
        name: 'Data Structures & Algorithms',
        code: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        description: 'Synthetic demo course covering arrays, trees, graphs, and algorithm analysis.',
        createdBy: 'demo-dir-001',
        createdAt: createdAtBase,
        updatedAt: createdAtBase
      }
    },
    {
      id: 'sub_demo_cs202',
      data: {
        id: 'sub_demo_cs202',
        name: 'Database Management Systems',
        code: 'CS202',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        description: 'Synthetic demo course covering relational modeling, SQL, and indexing.',
        createdBy: 'demo-dir-001',
        createdAt: createdAtBase,
        updatedAt: createdAtBase
      }
    },
    {
      id: 'sub_demo_cs301',
      data: {
        id: 'sub_demo_cs301',
        name: 'Operating Systems',
        code: 'CS301',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '3rd Year',
        description: 'Synthetic demo course covering processes, scheduling, memory, and filesystems.',
        createdBy: 'demo-dir-001',
        createdAt: createdAtBase,
        updatedAt: createdAtBase
      }
    },
    {
      id: 'sub_demo_ec201',
      data: {
        id: 'sub_demo_ec201',
        name: 'Digital Signal Processing',
        code: 'EC201',
        institution: DEMO_INSTITUTION,
        department: 'Electronics & Communication',
        year: '2nd Year',
        description: 'Unassigned synthetic subject useful for testing empty faculty/material states.',
        createdBy: 'demo-dir-001',
        createdAt: createdAtBase,
        updatedAt: createdAtBase
      }
    }
  ];

  // 5. teacher_subject_assignments
  const teacher_subject_assignments = [
    {
      id: 'tsa_demo_fac001_cs201_seca',
      data: {
        id: 'tsa_demo_fac001_cs201_seca',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A',
        scope: 'section',
        assignedBy: 'demo-dir-001',
        assignedAt: createdAtBase,
        status: 'active',
        driveFolderStatus: 'active'
      }
    },
    {
      id: 'tsa_demo_fac001_cs201_secb',
      data: {
        id: 'tsa_demo_fac001_cs201_secb',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec B',
        scope: 'section',
        assignedBy: 'demo-dir-001',
        assignedAt: createdAtBase,
        status: 'active',
        driveFolderStatus: 'active'
      }
    },
    {
      id: 'tsa_demo_fac001_cs202_all',
      data: {
        id: 'tsa_demo_fac001_cs202_all',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs202',
        subjectName: 'Database Management Systems',
        subjectCode: 'CS202',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: '',
        scope: 'all',
        assignedBy: 'demo-dir-001',
        assignedAt: createdAtBase,
        status: 'active',
        driveFolderStatus: 'active'
      }
    },
    {
      id: 'tsa_demo_fac002_cs301_seca',
      data: {
        id: 'tsa_demo_fac002_cs301_seca',
        teacherUid: 'demo-fac-002',
        teacherName: 'Prof. Rohit Demo',
        teacherEmail: 'rohit.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs301',
        subjectName: 'Operating Systems',
        subjectCode: 'CS301',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Sec A',
        scope: 'section',
        assignedBy: 'demo-dir-001',
        assignedAt: createdAtBase,
        status: 'active',
        driveFolderStatus: 'deferred'
      }
    }
  ];

  // 6. faculty_storage_integrations (server-only; mock Drive connected for demo-fac-001 only,
  // demo-fac-002 intentionally absent to test disconnected Drive UI state!)
  const faculty_storage_integrations = [
    {
      id: 'demo-fac-001',
      data: {
        facultyUid: 'demo-fac-001',
        provider: 'google',
        accountEmail: 'ananya.demo@sangam-demo.example.edu',
        accountName: 'Prof. Ananya Demo (Mock Drive)',
        status: 'connected',
        encryptedAccessToken: 'mock-offline-access-placeholder',
        accessTokenIv: '000000000000000000000000',
        accessTokenAuthTag: '00000000000000000000000000000000',
        encryptedRefreshToken: 'mock-offline-refresh-placeholder',
        refreshTokenIv: '000000000000000000000000',
        refreshTokenAuthTag: '00000000000000000000000000000000',
        scope: 'mock-offline-drive-only',
        tokenExpiresAt: now.getTime() + 24 * 60 * 60 * 1000,
        connectedAt: createdAtBase,
        updatedAt: todayIso,
        lastError: null
      }
    }
  ];

  // 7. faculty_subject_folders (mock local folder mappings)
  const faculty_subject_folders = [
    {
      id: 'demo-fac-001_sub_demo_cs201',
      data: {
        id: 'demo-fac-001_sub_demo_cs201',
        teacherUid: 'demo-fac-001',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        driveFolderId: 'mock_folder_cs201',
        driveFolderName: 'CS201 - Data Structures & Algorithms',
        rootFolderId: 'mock_root_demo_fac_001',
        status: 'active',
        createdAt: createdAtBase,
        updatedAt: recentIso
      }
    },
    {
      id: 'demo-fac-001_sub_demo_cs202',
      data: {
        id: 'demo-fac-001_sub_demo_cs202',
        teacherUid: 'demo-fac-001',
        subjectId: 'sub_demo_cs202',
        subjectName: 'Database Management Systems',
        subjectCode: 'CS202',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        driveFolderId: 'mock_folder_cs202',
        driveFolderName: 'CS202 - Database Management Systems',
        rootFolderId: 'mock_root_demo_fac_001',
        status: 'active',
        createdAt: createdAtBase,
        updatedAt: recentIso
      }
    }
  ];

  // 8. timetables (ID strictly matches ${inst}_${dept}_${year}_${sec}_${day}_P${period})
  const timetableSlots = [
    { department: 'Computer Science', year: '2nd Year', section: 'Sec A', day: 'Monday', period: 1, startTime: '09:30', endTime: '10:20', subject: 'Data Structures & Algorithms', type: 'Lecture', teacherUid: 'demo-fac-001', teacherName: 'Prof. Ananya Demo', room: 'CS-201' },
    { department: 'Computer Science', year: '2nd Year', section: 'Sec A', day: 'Monday', period: 2, startTime: '10:20', endTime: '11:10', subject: 'Database Management Systems', type: 'Lecture', teacherUid: 'demo-fac-001', teacherName: 'Prof. Ananya Demo', room: 'CS-201' },
    { department: 'Computer Science', year: '2nd Year', section: 'Sec A', day: 'Tuesday', period: 3, startTime: '11:10', endTime: '12:00', subject: 'Data Structures Lab', type: 'Lab', teacherUid: 'demo-fac-001', teacherName: 'Prof. Ananya Demo', room: 'LAB-02' },
    { department: 'Computer Science', year: '2nd Year', section: 'Sec A', day: 'Wednesday', period: 4, startTime: '12:00', endTime: '12:50', subject: 'Library / Self Study', type: 'Self Study', teacherUid: '', teacherName: '', room: 'LIB-1' },
    { department: 'Computer Science', year: '2nd Year', section: 'Sec B', day: 'Monday', period: 3, startTime: '11:10', endTime: '12:00', subject: 'Data Structures & Algorithms', type: 'Lecture', teacherUid: 'demo-fac-001', teacherName: 'Prof. Ananya Demo', room: 'CS-202' },
    { department: 'Computer Science', year: '2nd Year', section: 'Sec B', day: 'Thursday', period: 2, startTime: '10:20', endTime: '11:10', subject: 'Database Management Systems', type: 'Tutorial', teacherUid: 'demo-fac-001', teacherName: 'Prof. Ananya Demo', room: 'CS-202' },
    { department: 'Computer Science', year: '3rd Year', section: 'Sec A', day: 'Tuesday', period: 1, startTime: '09:30', endTime: '10:20', subject: 'Operating Systems', type: 'Lecture', teacherUid: 'demo-fac-002', teacherName: 'Prof. Rohit Demo', room: 'CS-301' },
    { department: 'Computer Science', year: '3rd Year', section: 'Sec A', day: 'Friday', period: 6, startTime: '14:00', endTime: '14:50', subject: 'Operating Systems Lab', type: 'Lab', teacherUid: 'demo-fac-002', teacherName: 'Prof. Rohit Demo', room: 'LAB-04' }
  ];
  const timetables = timetableSlots.map((slot) => ({
    id: `${DEMO_INSTITUTION}_${slot.department}_${slot.year}_${slot.section}_${slot.day}_P${slot.period}`,
    data: {
      institution: DEMO_INSTITUTION,
      ...slot,
      updatedAt: todayIso,
      updatedBy: 'demo-dir-001'
    }
  }));

  // 9. attendance_sessions & attendance_records (strictly match firestore.rules schema)
  const sessionSpecs = [
    {
      sessionId: 'sess_demo_cs2a_d1_p1',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec A',
      date: dateYmdOffset(now, -3),
      period: 1,
      subject: 'Data Structures & Algorithms',
      markedBy: 'demo-fac-001',
      students: [
        { uid: 'demo-stu-001', name: 'Aarav Sample', status: 'Present' },
        { uid: 'demo-stu-002', name: 'Diya Sample', status: 'Present' },
        { uid: 'demo-stu-003', name: 'Kabir Sample', status: 'Absent' },
        { uid: 'demo-stu-004', name: 'Nisha Sample', status: 'Present' }
      ]
    },
    {
      sessionId: 'sess_demo_cs2a_d2_p2',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec A',
      date: dateYmdOffset(now, -1),
      period: 2,
      subject: 'Database Management Systems',
      markedBy: 'demo-fac-001',
      students: [
        { uid: 'demo-stu-001', name: 'Aarav Sample', status: 'Present' },
        { uid: 'demo-stu-002', name: 'Diya Sample', status: 'Absent' },
        { uid: 'demo-stu-003', name: 'Kabir Sample', status: 'Present' },
        { uid: 'demo-stu-004', name: 'Nisha Sample', status: 'Present' }
      ]
    },
    {
      sessionId: 'sess_demo_cs2b_d1_p3',
      department: 'Computer Science',
      year: '2nd Year',
      section: 'Sec B',
      date: dateYmdOffset(now, -2),
      period: 3,
      subject: 'Data Structures & Algorithms',
      markedBy: 'demo-fac-001',
      students: [
        { uid: 'demo-stu-005', name: 'Rohan Sample', status: 'Present' },
        { uid: 'demo-stu-006', name: 'Priya Sample', status: 'Present' },
        { uid: 'demo-stu-007', name: 'Vikram Sample', status: 'Present' },
        { uid: 'demo-stu-008', name: 'Tara Sample', status: 'Absent' }
      ]
    },
    {
      sessionId: 'sess_demo_cs3a_d1_p1',
      department: 'Computer Science',
      year: '3rd Year',
      section: 'Sec A',
      date: dateYmdOffset(now, -1),
      period: 1,
      subject: 'Operating Systems',
      markedBy: 'demo-fac-002',
      students: [
        { uid: 'demo-stu-009', name: 'Ishaan Sample', status: 'Present' },
        { uid: 'demo-stu-010', name: 'Sneha Sample', status: 'Present' },
        { uid: 'demo-stu-011', name: 'Arjun Sample', status: 'Absent' },
        { uid: 'demo-stu-012', name: 'Kavya Sample', status: 'Present' }
      ]
    }
  ];

  const attendance_sessions = [];
  const attendance_records = [];
  for (const s of sessionSpecs) {
    const presentCount = s.students.filter((st) => st.status === 'Present').length;
    const absentCount = s.students.length - presentCount;
    const markedAt = `${s.date}T10:30:00.000Z`;
    attendance_sessions.push({
      id: s.sessionId,
      data: {
        sessionId: s.sessionId,
        institution: DEMO_INSTITUTION,
        department: s.department,
        year: s.year,
        section: s.section,
        date: s.date,
        period: s.period,
        subject: s.subject,
        markedBy: s.markedBy,
        markedAt,
        presentCount,
        absentCount,
        totalStudents: s.students.length
      }
    });
    for (const st of s.students) {
      attendance_records.push({
        id: `${s.sessionId}_${st.uid}`,
        data: {
          sessionId: s.sessionId,
          institution: DEMO_INSTITUTION,
          department: s.department,
          year: s.year,
          section: s.section,
          date: s.date,
          period: s.period,
          subject: s.subject,
          studentUid: st.uid,
          studentName: st.name,
          status: st.status,
          markedBy: s.markedBy,
          markedAt
        }
      });
    }
  }

  // 10. announcements (spanning institution, branch, year, and section scopes)
  const announcements = [
    {
      id: 'ann_demo_inst_001',
      data: {
        id: 'ann_demo_inst_001',
        title: 'Welcome to Sangam Demo Semester',
        content: 'Synthetic institution-wide notice confirming offline demo mode is active with sample academic data.',
        scopeType: 'institution',
        institution: DEMO_INSTITUTION,
        department: '',
        year: '',
        section: '',
        authorUid: 'demo-dir-001',
        authorName: 'Dr. Demo Director',
        authorRole: 'director',
        authorEmail: 'director@sangam-demo.example.edu',
        priority: 'normal',
        category: 'General',
        attachments: [],
        createdAt: isoDaysOffset(now, -7, 9),
        updatedAt: isoDaysOffset(now, -7, 9)
      }
    },
    {
      id: 'ann_demo_inst_urgent_002',
      data: {
        id: 'ann_demo_inst_urgent_002',
        title: 'Demo Internal Assessment Schedule Published',
        content: 'Review the updated timetable before next week. This is a sample urgent notice for UI verification.',
        scopeType: 'institution',
        institution: DEMO_INSTITUTION,
        department: '',
        year: '',
        section: '',
        authorUid: 'demo-dir-001',
        authorName: 'Dr. Demo Director',
        authorRole: 'director',
        authorEmail: 'director@sangam-demo.example.edu',
        priority: 'urgent',
        category: 'Exam',
        attachments: [],
        createdAt: isoDaysOffset(now, -2, 8),
        updatedAt: isoDaysOffset(now, -2, 8)
      }
    },
    {
      id: 'ann_demo_branch_cs_003',
      data: {
        id: 'ann_demo_branch_cs_003',
        title: 'Computer Science Coding Lab Orientation',
        content: 'All Computer Science students should verify access to their demo coursework view before lab sessions.',
        scopeType: 'branch',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '',
        section: '',
        authorUid: 'demo-dir-001',
        authorName: 'Dr. Demo Director',
        authorRole: 'director',
        authorEmail: 'director@sangam-demo.example.edu',
        priority: 'normal',
        category: 'Academic',
        attachments: [],
        createdAt: isoDaysOffset(now, -5, 11),
        updatedAt: isoDaysOffset(now, -5, 11)
      }
    },
    {
      id: 'ann_demo_year_cs2_004',
      data: {
        id: 'ann_demo_year_cs2_004',
        title: 'CS 2nd Year DBMS Study Notes Available',
        content: 'Sample relational normalization notes have been published for all CS 2nd Year sections.',
        scopeType: 'year',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: '',
        authorUid: 'demo-fac-001',
        authorName: 'Prof. Ananya Demo',
        authorRole: 'faculty',
        authorEmail: 'ananya.demo@sangam-demo.example.edu',
        priority: 'normal',
        category: 'Academic',
        attachments: [],
        createdAt: isoDaysOffset(now, -3, 14),
        updatedAt: isoDaysOffset(now, -3, 14)
      }
    },
    {
      id: 'ann_demo_sec_cs2a_005',
      data: {
        id: 'ann_demo_sec_cs2a_005',
        title: 'Sec A — Binary Trees Worksheet Reminder',
        content: 'Please submit the synthetic DSA Problem Set 1 PDF before the upcoming deadline.',
        scopeType: 'section',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A',
        authorUid: 'demo-fac-001',
        authorName: 'Prof. Ananya Demo',
        authorRole: 'faculty',
        authorEmail: 'ananya.demo@sangam-demo.example.edu',
        priority: 'urgent',
        category: 'Assignment',
        attachments: [],
        createdAt: isoDaysOffset(now, -1, 12),
        updatedAt: isoDaysOffset(now, -1, 12)
      }
    },
    {
      id: 'ann_demo_sec_cs3a_006',
      data: {
        id: 'ann_demo_sec_cs3a_006',
        title: 'CS 3rd Year OS Scheduling Quiz Prep',
        content: 'Review CPU scheduling algorithms from the lecture summary before Friday lab.',
        scopeType: 'section',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Sec A',
        authorUid: 'demo-fac-002',
        authorName: 'Prof. Rohit Demo',
        authorRole: 'faculty',
        authorEmail: 'rohit.demo@sangam-demo.example.edu',
        priority: 'normal',
        category: 'Academic',
        attachments: [],
        createdAt: todayIso,
        updatedAt: todayIso
      }
    }
  ];

  // 11. assignments (upcoming, soon, past-due)
  const assignments = [
    {
      id: 'asg_demo_cs2a_001',
      data: {
        id: 'asg_demo_cs2a_001',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A',
        subject: 'Data Structures & Algorithms',
        title: 'DSA Problem Set 1: Binary Trees',
        description: 'Synthetic assignment covering tree traversals and balanced tree operations.',
        dueDate: dateYmdOffset(now, 7),
        checkSimilarity: false,
        storageProvider: 'google',
        driveFileId: 'mock_file_asg_cs2a_001',
        driveFileName: 'DSA_Problem_Set_1.pdf',
        fileSizeBytes: 640,
        mimeType: 'application/pdf',
        idempotencyKey: 'seed_asg_demo_cs2a_001',
        createdAt: isoDaysOffset(now, -6, 9),
        updatedAt: isoDaysOffset(now, -6, 9)
      }
    },
    {
      id: 'asg_demo_cs2b_002',
      data: {
        id: 'asg_demo_cs2b_002',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec B',
        subject: 'Data Structures & Algorithms',
        title: 'DSA Lab Exercise: Graph BFS & DFS',
        description: 'Synthetic lab assignment covering breadth-first and depth-first traversal.',
        dueDate: dateYmdOffset(now, 5),
        checkSimilarity: false,
        storageProvider: 'google',
        driveFileId: 'mock_file_asg_cs2b_002',
        driveFileName: 'DSA_Graph_Traversal_Lab.pdf',
        fileSizeBytes: 640,
        mimeType: 'application/pdf',
        idempotencyKey: 'seed_asg_demo_cs2b_002',
        createdAt: isoDaysOffset(now, -4, 9),
        updatedAt: isoDaysOffset(now, -4, 9)
      }
    },
    {
      id: 'asg_demo_cs2a_past_003',
      data: {
        id: 'asg_demo_cs2a_past_003',
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        section: 'Sec A',
        subject: 'Database Management Systems',
        title: 'DBMS ER Diagram Worksheet (Closed)',
        description: 'Past-due synthetic assignment useful for verifying closed deadline states.',
        dueDate: dateYmdOffset(now, -2),
        checkSimilarity: false,
        storageProvider: 'google',
        driveFileId: 'mock_file_asg_cs2a_003',
        driveFileName: 'DBMS_ER_Worksheet.pdf',
        fileSizeBytes: 640,
        mimeType: 'application/pdf',
        idempotencyKey: 'seed_asg_demo_cs2a_past_003',
        createdAt: isoDaysOffset(now, -12, 9),
        updatedAt: isoDaysOffset(now, -12, 9)
      }
    },
    {
      id: 'asg_demo_cs3a_004',
      data: {
        id: 'asg_demo_cs3a_004',
        teacherUid: 'demo-fac-002',
        teacherName: 'Prof. Rohit Demo',
        teacherEmail: 'rohit.demo@sangam-demo.example.edu',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '3rd Year',
        section: 'Sec A',
        subject: 'Operating Systems',
        title: 'OS Assignment 1: Process Scheduling',
        description: 'Synthetic assignment comparing FCFS, SJF, and Round Robin scheduling.',
        dueDate: dateYmdOffset(now, 10),
        checkSimilarity: false,
        storageProvider: 'google',
        driveFileId: 'mock_file_asg_cs3a_004',
        driveFileName: 'OS_Scheduling_Assignment.pdf',
        fileSizeBytes: 640,
        mimeType: 'application/pdf',
        idempotencyKey: 'seed_asg_demo_cs3a_004',
        createdAt: isoDaysOffset(now, -3, 10),
        updatedAt: isoDaysOffset(now, -3, 10)
      }
    }
  ];

  // 12. submissions (doc ID strictly ${assignmentId}_${studentUid})
  const submissionSpecs = [
    { assignmentId: 'asg_demo_cs2a_001', assignmentTitle: 'DSA Problem Set 1: Binary Trees', studentUid: 'demo-stu-001', studentName: 'Aarav Sample', teacherUid: 'demo-fac-001', section: 'Sec A', year: '2nd Year', daysAgo: -2 },
    { assignmentId: 'asg_demo_cs2a_001', assignmentTitle: 'DSA Problem Set 1: Binary Trees', studentUid: 'demo-stu-002', studentName: 'Diya Sample', teacherUid: 'demo-fac-001', section: 'Sec A', year: '2nd Year', daysAgo: -1 },
    { assignmentId: 'asg_demo_cs2a_past_003', assignmentTitle: 'DBMS ER Diagram Worksheet (Closed)', studentUid: 'demo-stu-001', studentName: 'Aarav Sample', teacherUid: 'demo-fac-001', section: 'Sec A', year: '2nd Year', daysAgo: -4 },
    { assignmentId: 'asg_demo_cs2a_past_003', assignmentTitle: 'DBMS ER Diagram Worksheet (Closed)', studentUid: 'demo-stu-003', studentName: 'Kabir Sample', teacherUid: 'demo-fac-001', section: 'Sec A', year: '2nd Year', daysAgo: -3 },
    { assignmentId: 'asg_demo_cs2b_002', assignmentTitle: 'DSA Lab Exercise: Graph BFS & DFS', studentUid: 'demo-stu-005', studentName: 'Rohan Sample', teacherUid: 'demo-fac-001', section: 'Sec B', year: '2nd Year', daysAgo: -1 },
    { assignmentId: 'asg_demo_cs3a_004', assignmentTitle: 'OS Assignment 1: Process Scheduling', studentUid: 'demo-stu-009', studentName: 'Ishaan Sample', teacherUid: 'demo-fac-002', section: 'Sec A', year: '3rd Year', daysAgo: 0 }
  ];
  const accountByUid = new Map(DEMO_ACCOUNTS.map((a) => [a.uid, a]));
  const submissions = submissionSpecs.map((sub) => {
    const id = `${sub.assignmentId}_${sub.studentUid}`;
    const submittedAt = isoDaysOffset(now, sub.daysAgo, 15);
    const canonicalAcct = accountByUid.get(sub.studentUid);
    return {
      id,
      data: {
        id,
        assignmentId: sub.assignmentId,
        assignmentTitle: sub.assignmentTitle,
        studentUid: sub.studentUid,
        studentName: sub.studentName,
        studentEmail: canonicalAcct?.email || '',
        // Kept empty to stay strictly consistent with firestore.rules isValidUserSchema() (no rollNumber on users).
        studentRoll: '',
        teacherUid: sub.teacherUid,
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: sub.year,
        section: sub.section,
        storageProvider: 'google_drive',
        driveFileId: `mock_file_sub_${id}`,
        fileName: `Submission_${sub.studentUid}.pdf`,
        originalFileName: `${sub.studentUid}_solution.pdf`,
        fileSizeBytes: 640,
        mimeType: 'application/pdf',
        idempotencyKey: `seed_sub_${id}`,
        submittedAt,
        updatedAt: submittedAt
      }
    };
  });

  // 13. study_materials (year-wide published, section-scoped published, + 1 unpublished draft)
  const study_materials = [
    {
      id: 'mat_demo_cs201_notes_001',
      data: {
        id: 'mat_demo_cs201_notes_001',
        driveFileId: 'mock_file_mat_cs201_001',
        driveFileName: 'DSA_Unit1_Trees_Notes.pdf',
        driveFolderId: 'mock_folder_cs201',
        fileName: 'DSA_Unit1_Trees_Notes.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 640,
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        scope: 'year',
        isYearWide: true,
        section: '',
        category: 'Lecture Notes',
        title: 'Unit 1: Trees & Recursion Summary',
        description: 'Synthetic year-wide lecture notes for CS 2nd Year.',
        storageProvider: 'google',
        isPublished: true,
        uploadedAt: isoDaysOffset(now, -10, 10),
        publishedAt: isoDaysOffset(now, -10, 10),
        unpublishedAt: null,
        unavailabilityDetectedAt: null,
        status: 'active',
        availabilityStatus: 'available',
        lifecycleHistory: [
          {
            action: 'created',
            timestamp: isoDaysOffset(now, -10, 10),
            actorUid: 'demo-fac-001',
            actorName: 'Prof. Ananya Demo',
            actorRole: 'faculty',
            details: 'Synthetic demo material created'
          }
        ],
        createdAt: isoDaysOffset(now, -10, 10),
        updatedAt: isoDaysOffset(now, -10, 10)
      }
    },
    {
      id: 'mat_demo_cs201_seca_002',
      data: {
        id: 'mat_demo_cs201_seca_002',
        driveFileId: 'mock_file_mat_cs201_002',
        driveFileName: 'DSA_SecA_Practice_Problems.pdf',
        driveFolderId: 'mock_folder_cs201',
        fileName: 'DSA_SecA_Practice_Problems.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 640,
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        scope: 'section',
        isYearWide: false,
        section: 'Sec A',
        category: 'Practice Sheet',
        title: 'Sec A Extra Practice Sheet',
        description: 'Section-scoped demo material visible only to CS 2nd Year Sec A students.',
        storageProvider: 'google',
        isPublished: true,
        uploadedAt: isoDaysOffset(now, -5, 11),
        publishedAt: isoDaysOffset(now, -5, 11),
        unpublishedAt: null,
        unavailabilityDetectedAt: null,
        status: 'active',
        availabilityStatus: 'available',
        lifecycleHistory: [
          {
            action: 'created',
            timestamp: isoDaysOffset(now, -5, 11),
            actorUid: 'demo-fac-001',
            actorName: 'Prof. Ananya Demo',
            actorRole: 'faculty',
            details: 'Synthetic section-scoped demo material created'
          }
        ],
        createdAt: isoDaysOffset(now, -5, 11),
        updatedAt: isoDaysOffset(now, -5, 11)
      }
    },
    {
      id: 'mat_demo_cs202_notes_003',
      data: {
        id: 'mat_demo_cs202_notes_003',
        driveFileId: 'mock_file_mat_cs202_003',
        driveFileName: 'DBMS_Normalization_Guide.pdf',
        driveFolderId: 'mock_folder_cs202',
        fileName: 'DBMS_Normalization_Guide.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 640,
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs202',
        subjectName: 'Database Management Systems',
        subjectCode: 'CS202',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        scope: 'year',
        isYearWide: true,
        section: '',
        category: 'Lecture Notes',
        title: 'DBMS Normalization Guide (1NF–BCNF)',
        description: 'Synthetic DBMS guide available across CS 2nd Year.',
        storageProvider: 'google',
        isPublished: true,
        uploadedAt: isoDaysOffset(now, -3, 13),
        publishedAt: isoDaysOffset(now, -3, 13),
        unpublishedAt: null,
        unavailabilityDetectedAt: null,
        status: 'active',
        availabilityStatus: 'available',
        lifecycleHistory: [
          {
            action: 'created',
            timestamp: isoDaysOffset(now, -3, 13),
            actorUid: 'demo-fac-001',
            actorName: 'Prof. Ananya Demo',
            actorRole: 'faculty',
            details: 'Synthetic DBMS notes published'
          }
        ],
        createdAt: isoDaysOffset(now, -3, 13),
        updatedAt: isoDaysOffset(now, -3, 13)
      }
    },
    {
      id: 'mat_demo_cs201_draft_004',
      data: {
        id: 'mat_demo_cs201_draft_004',
        driveFileId: 'mock_file_mat_cs201_004',
        driveFileName: 'DSA_Draft_Solutions.pdf',
        driveFolderId: 'mock_folder_cs201',
        fileName: 'DSA_Draft_Solutions.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 640,
        teacherUid: 'demo-fac-001',
        teacherName: 'Prof. Ananya Demo',
        teacherEmail: 'ananya.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs201',
        subjectName: 'Data Structures & Algorithms',
        subjectCode: 'CS201',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '2nd Year',
        scope: 'section',
        isYearWide: false,
        section: 'Sec A',
        category: 'Reference',
        title: 'Draft Answer Key (Unpublished)',
        description: 'Unpublished synthetic draft visible only to faculty/director, not students.',
        storageProvider: 'google',
        isPublished: false,
        uploadedAt: recentIso,
        publishedAt: null,
        unpublishedAt: recentIso,
        unavailabilityDetectedAt: null,
        status: 'active',
        availabilityStatus: 'available',
        lifecycleHistory: [
          {
            action: 'created',
            timestamp: recentIso,
            actorUid: 'demo-fac-001',
            actorName: 'Prof. Ananya Demo',
            actorRole: 'faculty',
            details: 'Synthetic unpublished draft created'
          }
        ],
        createdAt: recentIso,
        updatedAt: recentIso
      }
    },
    {
      id: 'mat_demo_cs301_notes_005',
      data: {
        id: 'mat_demo_cs301_notes_005',
        driveFileId: 'mock_file_mat_cs301_005',
        driveFileName: 'OS_Scheduling_Summary.pdf',
        driveFolderId: 'mock_folder_cs301',
        fileName: 'OS_Scheduling_Summary.pdf',
        mimeType: 'application/pdf',
        fileSizeBytes: 640,
        teacherUid: 'demo-fac-002',
        teacherName: 'Prof. Rohit Demo',
        teacherEmail: 'rohit.demo@sangam-demo.example.edu',
        subjectId: 'sub_demo_cs301',
        subjectName: 'Operating Systems',
        subjectCode: 'CS301',
        institution: DEMO_INSTITUTION,
        department: 'Computer Science',
        year: '3rd Year',
        scope: 'section',
        isYearWide: false,
        section: 'Sec A',
        category: 'Lecture Notes',
        title: 'CPU Scheduling Algorithms Summary',
        description: 'Synthetic OS lecture summary for CS 3rd Year Sec A.',
        storageProvider: 'google',
        isPublished: true,
        uploadedAt: isoDaysOffset(now, -2, 10),
        publishedAt: isoDaysOffset(now, -2, 10),
        unpublishedAt: null,
        unavailabilityDetectedAt: null,
        status: 'active',
        availabilityStatus: 'available',
        lifecycleHistory: [
          {
            action: 'created',
            timestamp: isoDaysOffset(now, -2, 10),
            actorUid: 'demo-fac-002',
            actorName: 'Prof. Rohit Demo',
            actorRole: 'faculty',
            details: 'Synthetic OS summary published'
          }
        ],
        createdAt: isoDaysOffset(now, -2, 10),
        updatedAt: isoDaysOffset(now, -2, 10)
      }
    }
  ];

  const collections = {
    users,
    authorized_staff,
    authorized_roles,
    teacher_allocations,
    subjects,
    teacher_subject_assignments,
    faculty_storage_integrations,
    faculty_subject_folders,
    timetables,
    attendance_sessions,
    attendance_records,
    announcements,
    assignments,
    submissions,
    study_materials
  };

  const summary = {};
  for (const [name, docs] of Object.entries(collections)) {
    summary[name] = docs.length;
  }

  return { collections, summary };
}

export default {
  DEMO_INSTITUTION,
  DEMO_DEFAULT_PASSWORD,
  DEMO_DEPARTMENTS,
  DEMO_ACADEMIC_YEARS,
  DEMO_SECTIONS,
  DEMO_ACCOUNTS,
  buildDemoDataset
};
