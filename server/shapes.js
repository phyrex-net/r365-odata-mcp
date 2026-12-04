'use strict';
const metadata = require('./metadata.json');

const entitySets = metadata.entitySets;
const SET_NAMES = Object.keys(entitySets);

// Sales endpoints: 31-day cap per request, no $select / $count (R365 OData connector docs).
const SALES_SETS = new Set(['SalesEmployee', 'SalesDetail', 'SalesPayment']);

function canonicalSet(name) {
  const hit = SET_NAMES.find((n) => n.toLowerCase() === String(name).toLowerCase());
  return hit || null;
}

function canonicalField(set, field) {
  const fields = Object.keys(entitySets[set].fields);
  return fields.find((f) => f.toLowerCase() === String(field).toLowerCase()) || null;
}

// target name -> source field in $metadata
const MAPS = {
  SalesCheck: ['SalesEmployee', {
    salesId: 'salesId', receiptNumber: 'receiptNumber', checkNumber: 'checkNumber', date: 'date', dayPart: 'dayPart',
    serviceType: 'serviceType', server: 'server', locationId: 'location', guests: 'numberofGuests', netSales: 'netSales',
    grossSales: 'grossSales', tax: 'taxAmount', tip: 'tipAmount', total: 'totalAmount', totalPayment: 'totalPayment',
    void: 'void', dailySalesSummaryId: 'dailySalesSummaryId',
  }],
  SalesItem: ['SalesDetail', {
    salesDetailId: 'salesdetailID', salesId: 'salesID', date: 'date', menuItem: 'menuitem', category: 'category',
    quantity: 'quantity', amount: 'amount', void: 'void', salesAccount: 'salesAccount', locationId: 'location',
  }],
  SalesPaymentLine: ['SalesPayment', {
    salesPaymentId: 'salespaymentId', salesId: 'salesID', date: 'date', name: 'name', paymentType: 'paymenttype',
    paymentGroup: 'paymentGroup', amount: 'amount', isException: 'isException', exclude: 'exclude', locationId: 'location',
  }],
  GlTransaction: ['Transaction', {
    transactionId: 'transactionId', transactionNumber: 'transactionNumber', name: 'name', type: 'type', date: 'date',
    locationId: 'locationId', locationName: 'locationName', companyId: 'companyId', isApproved: 'isApproved',
    isTemplate: 'isTemplate', rowVersion: 'rowVersion', createdOn: 'createdOn', modifiedOn: 'modifiedOn',
  }],
  GlTransactionLine: ['TransactionDetail', {
    transactionDetailId: 'transactionDetailId', transactionId: 'transactionId', locationId: 'locationId',
    glAccountId: 'glAccountId', itemId: 'itemId', debit: 'debit', credit: 'credit', amount: 'amount', quantity: 'quantity',
    unitOfMeasureName: 'unitOfMeasureName', comment: 'comment', rowType: 'rowType', rowVersion: 'rowVersion',
  }],
  GlAccount: ['GlAccount', {
    glAccountId: 'glAccountId', glAccountNumber: 'glAccountNumber', name: 'name', glType: 'glType', glTypeClass: 'glTypeClass',
    operationalCategory: 'operationalCategory', locationId: 'locationId', locationName: 'locationName',
    legalEntityName: 'legalEntityName',
  }],
  Location: ['Location', {
    locationId: 'locationId', name: 'name', locationNumber: 'locationNumber', legalEntityId: 'legalEntityId',
    legalEntityNumber: 'legalEntityNumber', legalEntityName: 'legalEntityName',
  }],
  LaborPunch: ['LaborDetail', {
    laborId: 'laborId', employee: 'employee', employeeId: 'employee_ID', jobTitle: 'jobTitle', locationId: 'location_ID',
    locationName: 'location', dateWorked: 'dateWorked', startTime: 'startTime', endTime: 'endTime', hours: 'hours',
    payRate: 'payRate', total: 'total', tipDeclaredAmount: 'tipDeclaredAmount', payrollStatus: 'payrollStatus',
    dailySalesSummaryId: 'dailySalesSummaryId',
  }],
};

function normalize(shape, row) {
  const [, map] = MAPS[shape];
  const out = {};
  for (const [to, from] of Object.entries(map)) out[to] = row[from] === undefined ? null : row[from];
  return out;
}

const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const sum = (rows, key) => round2(rows.reduce((a, r) => a + (Number(r[key]) || 0), 0));

module.exports = { entitySets, SET_NAMES, SALES_SETS, canonicalSet, canonicalField, MAPS, normalize, sum, round2 };
