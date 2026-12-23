import { Subject } from '../types/index';

/**
 * Official Semester V Subjects for Computer Science & Engineering (CSE)
 * EXACT SPELLING AND COURSE CODES AS SPECIFIED
 */
export const OFFICIAL_CSE_SEM_5_SUBJECTS: Omit<Subject, 'createdAt' | 'updatedAt'>[] = [
  {
    id: '23cs3501_ajp',
    code: '23CS3501',
    name: 'Advanced Java Programming',
    description: 'Advanced Java concepts, Collections framework, Multithreading, Generics, Lambda expressions, Streams API, and Enterprise design patterns.',
    active: true,
  },
  {
    id: '23cs3502_daa',
    code: '23CS3502',
    name: 'Design Analysis and Algorithms',
    description: 'Asymptotic complexity, Divide and Conquer, Greedy algorithms, Dynamic Programming, Graph algorithms, Backtracking, and NP-Completeness.',
    active: true,
  },
  {
    id: '23cs3503_ade',
    code: '23CS3503',
    name: 'Advanced Database Engineering',
    description: 'Advanced relational modeling, Query optimization, Transaction processing, Concurrency control, Distributed databases, Indexing, and NoSQL architecture.',
    active: true,
  },
  {
    id: '23cs3504_ajp_lab',
    code: '23CS3504',
    name: 'Advanced Java Programming Laboratory',
    description: 'Practical lab implementations of Advanced Java, socket programming, JDBC connectivity, multi-threaded servers, and GUI application development.',
    active: true,
  },
  {
    id: '23cs3505_daa_lab',
    code: '23CS3505',
    name: 'Design Analysis and Algorithms Laboratory',
    description: 'Hands-on practicals implementing sorting, graph traversals, shortest path, MST, dynamic programming, and complexity verification.',
    active: true,
  },
  {
    id: '23cs3506_ade_lab',
    code: '23CS3506',
    name: 'Advanced Database Engineering Laboratory',
    description: 'Complex SQL queries, PL/SQL stored procedures, functions, packages, triggers, indexing benchmarks, and NoSQL document store experiments.',
    active: true,
  },
  {
    id: '23cs3507_pec1',
    code: '23CS3507',
    name: 'Program Elective Course-I',
    description: 'Specialized CSE elective course covering advanced domain-specific computing topics for Semester V.',
    active: true,
  },
  {
    id: '23csmdxx_mm3',
    code: '23CSMDXX',
    name: 'Multidisciplinary Minor-III',
    description: 'Interdisciplinary curriculum minor track offering cross-domain engineering principles and applications.',
    active: true,
  },
  {
    id: '23oecs31_oe3',
    code: '23OECS31',
    name: 'Open Elective III',
    description: 'Broad-interest university open elective designed for interdisciplinary academic enrichment in Semester V.',
    active: true,
  },
];

/**
 * Official Semester VI Subjects for Computer Science & Engineering (CSE)
 * T.Y. B. Tech. | Rev: Course Structure/01/NEP/2023-24
 * Sharad Institute of Technology College of Engineering
 * Includes all core, lab, project, audit, individual PEC-II/PEC-III, and MDM-IV options.
 */
export const OFFICIAL_CSE_SEM_6_SUBJECTS: Omit<Subject, 'createdAt' | 'updatedAt'>[] = [
  {
    id: '23cs3601_ml',
    code: '23CS3601',
    name: 'Machine Learning',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 3 Credits (L:3). Supervised and unsupervised learning, regression, classification, clustering, model evaluation, and practical ML workflows.',
    active: true,
  },
  {
    id: '23cs3602_st',
    code: '23CS3602',
    name: 'Software Testing',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 2 Credits (L:2). Software testing fundamentals, black-box and white-box techniques, test planning, defect lifecycle, and automation.',
    active: true,
  },
  {
    id: '23cs3603_iot',
    code: '23CS3603',
    name: 'Internet-of-Things',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 3 Credits (L:3). IoT architecture, sensors and actuators, embedded protocols, cloud integration, edge computing, and IoT security.',
    active: true,
  },
  // Program Elective Course-II (PEC-II)
  {
    id: '23cs3604a_ba',
    code: '23CS3604A',
    name: 'Business Analytics',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-II · 3 Credits (L:3). Descriptive, predictive, and prescriptive analytics, data visualization, and data-driven business decision making.',
    active: true,
  },
  {
    id: '23cs3604b_csm',
    code: '23CS3604B',
    name: 'Cloud Services Management',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-II · 3 Credits (L:3). Cloud service models, SLA governance, resource orchestration, cost optimization, and cloud operations management.',
    active: true,
  },
  {
    id: '23cs3604c_cs',
    code: '23CS3604C',
    name: 'Cyber Security',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-II · 3 Credits (L:3). Network and application security, cryptography, threat modeling, vulnerability analysis, and cyber defense practices.',
    active: true,
  },
  {
    id: '23cs3604d_ot',
    code: '23CS3604D',
    name: 'Optimization Techniques',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-II · 3 Credits (L:3). Linear and non-linear programming, simplex methods, duality, dynamic optimization, and engineering problem formulation.',
    active: true,
  },
  // Program Elective Course-III (PEC-III)
  {
    id: '23cs3605a_iva',
    code: '23CS3605A',
    name: 'Image & Video Analytics',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-III · 3 Credits (L:3). Digital image processing, feature extraction, object detection, video tracking, and deep learning for vision.',
    active: true,
  },
  {
    id: '23cs3605b_cw',
    code: '23CS3605B',
    name: 'Cloud Warehouse',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-III · 3 Credits (L:3). Cloud data warehousing architectures, ETL/ELT pipelines, columnar storage, OLAP modeling, and scalable analytics.',
    active: true,
  },
  {
    id: '23cs3605c_eh',
    code: '23CS3605C',
    name: 'Ethical Hacking',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-III · 3 Credits (L:3). Reconnaissance, scanning, enumeration, penetration testing methodologies, exploitation defenses, and reporting.',
    active: true,
  },
  {
    id: '23cs3605d_sc',
    code: '23CS3605D',
    name: 'Soft Computing',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PEC-III · 3 Credits (L:3). Fuzzy logic systems, artificial neural networks, genetic algorithms, evolutionary computation, and hybrid models.',
    active: true,
  },
  // Laboratories & Project
  {
    id: '23cs3606_ml_lab',
    code: '23CS3606',
    name: 'Machine Learning Laboratory',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 1 Credit (P:2). Hands-on implementation of data preprocessing, regression, classification, clustering, and ML model evaluation pipelines.',
    active: true,
  },
  {
    id: '23cs3607_st_lab',
    code: '23CS3607',
    name: 'Software Testing Laboratory',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 1 Credit (P:2). Practical lab exercises in unit testing, integration testing, test case design, bug tracking, and automated test suites.',
    active: true,
  },
  {
    id: '23cs3608_iot_lab',
    code: '23CS3608',
    name: 'Internet-of-Things Laboratory',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PCC · 1 Credit (P:2). Practical interfacing of microcontrollers, sensors, actuators, MQTT/HTTP communication, and cloud IoT dashboards.',
    active: true,
  },
  {
    id: '23cs3609_mega_project_1',
    code: '23CS3609',
    name: 'Mega Project Phase-I',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'PROJ · 2 Credits (P:4). Problem identification, literature survey, system design, feasibility study, and initial prototype for capstone project.',
    active: true,
  },
  // Multidisciplinary Minor-IV (MDM-IV)
  {
    id: '23csmda4_cmp',
    code: '23CSMDA4',
    name: 'Crop Modeling & Prediction',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'MDM-IV (Agriculture) · 3 Credits (L:3). Agricultural data analysis, crop yield modeling, weather integration, and predictive decision support.',
    active: true,
  },
  {
    id: '23csmdb4_ee',
    code: '23CSMDB4',
    name: 'Engineering Economics',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'MDM-IV (Management) · 3 Credits (L:3). Time value of money, cost-benefit analysis, depreciation, break-even analysis, and project evaluation.',
    active: true,
  },
  {
    id: '23csmdc4_hcsp',
    code: '23CSMDC4',
    name: 'Healthcare Cyber Security and Privacy',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'MDM-IV (Healthcare) · 3 Credits (L:3). Medical data protection, healthcare security standards, privacy compliance, and securing clinical systems.',
    active: true,
  },
  // Audit Courses (VEC & MC)
  {
    id: '23hssm07_apt4',
    code: '23HSSM07',
    name: 'Aptitude Skills-IV',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'VEC · Audit (L:1). Quantitative aptitude, logical reasoning, verbal ability, and placement preparation skills for Semester VI.',
    active: true,
  },
  {
    id: '23hssm08_lang4',
    code: '23HSSM08',
    name: 'Language Skills-IV',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'VEC · Audit (P:2). Professional communication, technical writing, presentation skills, and interview readiness for Semester VI.',
    active: true,
  },
  {
    id: '23cs3610_coi',
    code: '23CS3610',
    name: 'Constitution of India',
    semesterId: 'sem_6',
    semesterNumber: 6,
    description: 'MC · Audit (L:1). Fundamental rights and duties, constitutional framework, governance structure, and civic responsibilities in India.',
    active: true,
  },
];

/**
 * Combined official CSE subjects across Semester V and Semester VI
 */
export const OFFICIAL_CSE_SUBJECTS: Omit<Subject, 'createdAt' | 'updatedAt'>[] = [
  ...OFFICIAL_CSE_SEM_5_SUBJECTS.map((s) => ({
    ...s,
    semesterId: s.semesterId || 'sem_5',
    semesterNumber: s.semesterNumber ?? 5,
  })),
  ...OFFICIAL_CSE_SEM_6_SUBJECTS,
];

/**
 * Prohibited Semester V subjects that must NEVER appear in the catalog, seeder, or filters.
 * Scoped specifically to Semester III/V entries so Semester VI audit courses (e.g. Aptitude Skills-IV,
 * Language Skills-IV) are allowed.
 */
export const EXCLUDED_SUBJECT_NAMES = [
  'Aptitude Skills-III',
  'Language Skills-III',
  'Mini Project – III',
  'Mini Project - III',
];

/**
 * Filter helper to ensure no excluded or duplicate subjects appear within a semester
 */
export function sanitizeSubjects(subjects: Subject[]): Subject[] {
  const seenCodes = new Set<string>();
  const seenNames = new Set<string>();

  return subjects.filter((subject) => {
    // 1. Exclude prohibited subjects
    const isExcluded = EXCLUDED_SUBJECT_NAMES.some(
      (excluded) =>
        subject.name.toLowerCase().includes(excluded.toLowerCase()) ||
        (subject.code && subject.code.toLowerCase().includes(excluded.toLowerCase()))
    );
    if (isExcluded) return false;

    // 2. Prevent duplicate entries by code or name within the same semester
    const semesterKey = (subject.semesterId || `sem_${subject.semesterNumber ?? 5}`).trim().toLowerCase();
    const normalizedCode = `${semesterKey}:${subject.code.trim().toUpperCase()}`;
    const normalizedName = `${semesterKey}:${subject.name.trim().toLowerCase()}`;

    if (seenCodes.has(normalizedCode) || seenNames.has(normalizedName)) {
      return false;
    }

    seenCodes.add(normalizedCode);
    seenNames.add(normalizedName);
    return true;
  });
}
