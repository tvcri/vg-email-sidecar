const fs = require('fs');
const path = require('path');

const {
  markNotificationSent,
  markNotificationFailed,
  getServiceRequest,
  getPerson,
  getVolunteersByCapability,
  getPendingEmailEvents,
  getPriorOpenCount,
} = require('./db');
const { sendEmail } = require('./gmail');
const { getTestConfig } = require('./config');
const { easternToday, pauseSuppressesOpen } = require('./pause');
const {
  buildHomeHelpOpenRequestTemplate,
  buildHomeHelpConfirmedRequestTemplate,
  buildRidesOpenRequestTemplate,
  buildRidesConfirmedRequestTemplate,
  buildErrandsOpenRequestTemplate,
  buildErrandsConfirmedRequestTemplate,
  buildTechSupportOpenRequestTemplate,
  buildTechSupportConfirmedRequestTemplate,
  buildRidesMemberConfirmedTemplate,
  buildHomeHelpMemberConfirmedTemplate,
  buildErrandsMemberConfirmedTemplate,
  buildTechSupportMemberConfirmedTemplate,
  buildCancelledTemplate,
  buildMemberCancelledTemplate,
  buildReminderTemplate,
  buildMemberReminderTemplate,
  buildEnrollIneligibleTemplate,
  buildMemberWelcomeTemplate,
  applyEnrollTestBanner,
} = require('./templates');

// Logo attached inline to member_welcome emails (see buildMemberWelcomeTemplate,
// which references it as cid:tvcri-logo). Loaded once at require time: the file
// is small, static, and ships in the image (Dockerfile COPYs assets/), so a
// missing file is a broken deployment and should fail fast at startup.
const WELCOME_LOGO = {
  cid: 'tvcri-logo',
  contentType: 'image/jpeg',
  content: fs.readFileSync(path.join(__dirname, '..', 'assets', 'tvcri-logo.jpg')).toString('base64'),
};

const SERVICE_TYPE_TO_CAPABILITY = {
  'Ride: Medical Appnt': 'Rides',
  'Ride: Shopping': 'Rides',
  'Ride: Activity/Event': 'Rides',
  'Ride: Personal Care': 'Rides',
  'Ride: Other': 'Rides',
  'Household Chores/Handy Help': 'Home Help',
  'Tech Support': 'Tech Support',
  'Errand: Shopping': 'Errands',
  'Errand: Pick up/delivery': 'Errands',
  'Errand: Other': 'Errands',
};

// service_request.serviceDate is a wall-clock civil date ('YYYY-MM-DD'), not an
// instant - it is already the correct calendar day and must never be run through
// new Date(isoString) + a timeZone option (see templates.js for the same trap).
function formatDateForSubject(serviceDate) {
  if (!serviceDate) return '';
  const [year, month, day] = serviceDate.split('-').map(Number);
  return `${month}/${day}/${year}`;
}

function getFirstName(fullName) {
  if (!fullName) return '';
  // Handle "Last, First" format
  if (fullName.includes(',')) {
    const parts = fullName.split(',');
    return parts[1].trim().split(' ')[0];
  }
  // Handle "First Last" format
  return fullName.split(' ')[0];
}

function getOpenRequestTemplate(serviceName, volunteerName, requestData) {
  if (serviceName === 'Household Chores/Handy Help') {
    return buildHomeHelpOpenRequestTemplate(volunteerName, requestData);
  }
  if (serviceName.startsWith('Ride:')) {
    return buildRidesOpenRequestTemplate(volunteerName, requestData);
  }
  if (serviceName.startsWith('Errand:')) {
    return buildErrandsOpenRequestTemplate(volunteerName, requestData);
  }
  if (serviceName === 'Tech Support') {
    return buildTechSupportOpenRequestTemplate(volunteerName, requestData);
  }
  return buildRidesOpenRequestTemplate(volunteerName, requestData);
}

function getConfirmedRequestTemplate(serviceName, volunteerName, requestData) {
  if (serviceName === 'Household Chores/Handy Help') {
    return buildHomeHelpConfirmedRequestTemplate(volunteerName, requestData);
  }
  if (serviceName.startsWith('Ride:')) {
    return buildRidesConfirmedRequestTemplate(volunteerName, requestData);
  }
  if (serviceName.startsWith('Errand:')) {
    return buildErrandsConfirmedRequestTemplate(volunteerName, requestData);
  }
  if (serviceName === 'Tech Support') {
    return buildTechSupportConfirmedRequestTemplate(volunteerName, requestData);
  }
  return buildRidesConfirmedRequestTemplate(volunteerName, requestData);
}

function getMemberConfirmedTemplate(serviceName, memberFirstName, volunteerData, requestData) {
  if (serviceName === 'Household Chores/Handy Help') {
    return buildHomeHelpMemberConfirmedTemplate(memberFirstName, volunteerData, requestData);
  }
  if (serviceName.startsWith('Ride:')) {
    return buildRidesMemberConfirmedTemplate(memberFirstName, volunteerData, requestData);
  }
  if (serviceName.startsWith('Errand:')) {
    return buildErrandsMemberConfirmedTemplate(memberFirstName, volunteerData, requestData);
  }
  if (serviceName === 'Tech Support') {
    return buildTechSupportMemberConfirmedTemplate(memberFirstName, volunteerData, requestData);
  }
  return buildRidesMemberConfirmedTemplate(memberFirstName, volunteerData, requestData);
}

function getCapabilityFromServiceType(serviceName) {
  return SERVICE_TYPE_TO_CAPABILITY[serviceName] || null;
}

const SUBJECT_ORDINALS = [null, '2nd', '3rd', '4th', '5th', '6th', '7th', '8th', '9th', '10th'];
const BODY_ORDINALS = [null, 'SECOND', 'THIRD', 'FOURTH', 'FIFTH', 'SIXTH', 'SEVENTH', 'EIGHTH', 'NINTH', 'TENTH']
  .map(word => word && `${word} REQUEST`);

// Automatic repeats for a ride that is still Open, queued at 5 AM Eastern by
// village-green's evt_queue_open_ride_nudges (migration 0042).
const NUDGE_EVENT_TYPES = ['two_week_nudge', 'one_week_nudge', 'last_chance'];

function isNudge(eventType) {
  return NUDGE_EVENT_TYPES.includes(eventType);
}

// payload.sendBefore is a civil Eastern date set when the row was queued: for a
// last chance, the day the member is called. A row without one is never sent.
function nudgeExpired(event, today = easternToday()) {
  const payload = typeof event.payload === 'string' ? JSON.parse(event.payload) : event.payload;
  return !payload?.sendBefore || today >= payload.sendBefore;
}

// An Azure log alert matches the text LAST CHANCE NOT SENT. Keep it unchanged.
async function failRequestEvent(event, reason) {
  if (event.eventType === 'last_chance') {
    console.error(`[${new Date().toISOString()}] LAST CHANCE NOT SENT for SR #${event.serviceRequestId}: ${reason}`);
  }
  await markNotificationFailed(event.id);
}

function getSubjectOrdinal(priorCount) {
  if (priorCount >= SUBJECT_ORDINALS.length) {
    console.warn(`Unexpected prior open count: ${priorCount}; no subject ordinal applied`);
    return null;
  }
  return SUBJECT_ORDINALS[priorCount];
}

function getBodyOrdinalPrefix(priorCount) {
  if (priorCount >= BODY_ORDINALS.length) {
    console.warn(`Unexpected prior open count: ${priorCount}; no body ordinal applied`);
    return null;
  }
  return BODY_ORDINALS[priorCount];
}

function buildSubject(baseSubject, isTestMode) {
  return isTestMode ? `[TEST] ${baseSubject}` : baseSubject;
}

async function buildOpenSubjectAndDescription({ subjectNumber, memberName, serviceDate, description, serviceRequestId, requestNumber, isTestMode, getPriorOpenCountFn, isLastChance = false }) {
  const dbCount = await getPriorOpenCountFn(serviceRequestId);
  // Legacy SRs (non-null requestNumber) had their first notification in the old system;
  // add 1 so the ordinal accounts for that presumed-sent original.
  const priorCount = dbCount + (requestNumber ? 1 : 0);

  if (priorCount >= SUBJECT_ORDINALS.length) {
    console.warn(`Unexpected prior open count: ${priorCount} for SR ${serviceRequestId}; no ordinal prefix applied`);
  }

  // "Last chance" replaces the ordinal rather than joining it.
  const subjectOrdinal = isLastChance ? 'Last chance' : SUBJECT_ORDINALS[priorCount] ?? null;
  const bodyPrefix = isLastChance ? 'LAST CHANCE' : BODY_ORDINALS[priorCount] ?? null;

  const dateStr = formatDateForSubject(serviceDate);
  const baseSubject = `${subjectOrdinal ? subjectOrdinal + ' ' : ''}SR Request #${subjectNumber}-For ${memberName}-Service Date: ${dateStr}`;
  const subject = buildSubject(baseSubject, isTestMode);

  const finalDescription = bodyPrefix
    ? `${bodyPrefix} ${description ?? ''}`
    : description;

  return { subject, description: finalDescription };
}

function applyTestBanner(html, intendedList) {
  const notice = `<tr>
            <td>
              <div style='margin: 20px 15px; padding: 10px; background-color: #fff3cd; border: 1px solid #ffc107; border-radius: 4px; font-size: 11px; color: #333;'>
                <strong style='color: #856404;'>TEST MODE:</strong> This email was sent to test recipients. Intended recipients would have been:<br><br>
                ${intendedList}
              </div>
            </td>
          </tr>`;
  return html.replace('</table>\n      </td>\n    </tr>\n  </table>\n</body>', `${notice}</table>\n      </td>\n    </tr>\n  </table>\n</body>`);
}

function deriveRecipientsForEvent(eventType, requestData) {
  if (eventType === 'open' || isNudge(eventType)) {
    return { sendToBccVolunteers: true, sendToVolunteer: false, sendToMember: false }
  }
  if (eventType === 'confirmed') {
    return { sendToBccVolunteers: false, sendToVolunteer: true, sendToMember: true }
  }
  if (eventType === 'cancelled') {
    const hasVolunteer = !!requestData.volunteerPersonId
    return { sendToBccVolunteers: false, sendToVolunteer: hasVolunteer, sendToMember: true }
  }
  // Reminders go to the assigned volunteer AND the member. Originally
  // volunteer-only (the customer's first four sample emails were all
  // volunteer-facing); on 2026-07-24 the customer supplied a member-facing
  // reminder template, so the member now gets one too - see
  // docs/superpowers/specs/2026-07-24-member-reminder-emails-design.md.
  //
  // NOTE: the reminder send branch in pollOnce does NOT consult this entry - it
  // gates on what resolveRecipientsForReminder resolved (shouldSkipReminder
  // already guarantees an assigned volunteer). Editing the flags here will NOT
  // change reminder routing; change the branch itself.
  if (eventType === 'reminder') {
    return { sendToBccVolunteers: false, sendToVolunteer: true, sendToMember: true }
  }
  return { sendToBccVolunteers: false, sendToVolunteer: false, sendToMember: false }
}

// A reminder row is enqueued at 07:00 ET, but pending rows are durable and the
// pending-events query has no age filter - if the sidecar is down or behind at
// that moment, the row is delivered whenever it next runs. Re-check the request
// at send time so a request cancelled during that gap does not get a reminder.
// status is already on the row getServiceRequest() fetched, so this costs no
// extra query.
function shouldSkipReminder(requestData) {
  if (requestData.status !== 'Confirmed') return true;
  if (!requestData.volunteerPersonId) return true;
  return false;
}

async function resolveRecipientsForOpenRequest(requestData, today = easternToday()) {
  const testConfig = getTestConfig();
  const capability = getCapabilityFromServiceType(requestData.serviceName);

  if (!capability) {
    console.warn(`Unknown service type: ${requestData.serviceName}`);
    return null;
  }

  const pool = await getVolunteersByCapability(requestData.villageId, capability);

  if (pool.length === 0) {
    console.warn(`No volunteers found for capability: ${capability}`);
    return null;
  }

  // Paused volunteers are dropped at send time (spec §4.1).
  const volunteers = pool.filter(v => !pauseSuppressesOpen(v, { today, serviceDate: requestData.serviceDate }));
  if (volunteers.length === 0) {
    return { suppressed: true };
  }

  const volunteerEmails = volunteers.map(v => v.email).filter(Boolean);
  if (volunteerEmails.length === 0) {
    console.warn(`No volunteer emails found for capability: ${capability}`);
    return null;
  }

  const bccList = volunteerEmails.join(', ');

  if (testConfig.overrideRecipients) {
    console.log(`[TEST MODE] Using override recipients: ${testConfig.overrideRecipients.join(', ')}`);
    return {
      bcc: testConfig.overrideRecipients.join(', '),
      volunteerNames: volunteers.map(v => v.fullName),
      // resolvedVolunteers is the real capability-matched pool, recorded in
      // recipients regardless of test mode. intendedVolunteers drives the
      // test-mode banner only.
      resolvedVolunteers: volunteers,
      intendedVolunteers: volunteers,
      isTestMode: true,
    };
  }

  return {
    bcc: bccList,
    volunteerNames: volunteers.map(v => v.fullName),
    resolvedVolunteers: volunteers,
    intendedVolunteers: null,
    isTestMode: false,
  };
}

async function resolveRecipientsForConfirmedRequest(requestData) {
  const testConfig = getTestConfig();

  const volunteer = await getPerson(requestData.volunteerPersonId);

  if (!volunteer || !volunteer.email) {
    console.warn(`Volunteer person not found or has no email: ${requestData.volunteerPersonId}`);
    return null;
  }

  const memberEmail = requestData.memberEmail;

  const intendedRecipients = [{ fullName: volunteer.fullName, email: volunteer.email }];
  if (memberEmail) {
    intendedRecipients.push({ fullName: requestData.memberName, email: memberEmail });
  }

  if (testConfig.overrideRecipients) {
    console.log(`[TEST MODE] Using override recipients: ${testConfig.overrideRecipients.join(', ')}`);
    return {
      volunteerEmail: testConfig.overrideRecipients.join(', '),
      // Only redirect a member send to the test recipients when the member
      // actually has an email in prod; otherwise keep it null so test mode
      // mirrors prod (which skips the member send) instead of fabricating an
      // extra email and recording a member recipient prod would never notify.
      memberEmail: memberEmail ? testConfig.overrideRecipients.join(', ') : null,
      volunteer,
      memberName: requestData.memberName,
      intendedRecipients,
      isTestMode: true,
    };
  }

  return {
    volunteerEmail: volunteer.email,
    memberEmail: memberEmail || null,
    volunteer,
    memberName: requestData.memberName,
    intendedRecipients: null,
    isTestMode: false,
  };
}

async function resolveRecipientsForCancelledRequest(requestData) {
  const testConfig = getTestConfig();

  const volunteer = requestData.volunteerPersonId
    ? await getPerson(requestData.volunteerPersonId)
    : null;

  if (requestData.volunteerPersonId && (!volunteer || !volunteer.email)) {
    console.warn(`Volunteer person not found or has no email: ${requestData.volunteerPersonId}`);
  }

  const memberEmail = requestData.memberEmail;

  const intendedRecipients = [];
  if (volunteer && volunteer.email) {
    intendedRecipients.push({ fullName: volunteer.fullName, email: volunteer.email });
  }
  if (memberEmail) {
    intendedRecipients.push({ fullName: requestData.memberName, email: memberEmail });
  }

  if (testConfig.overrideRecipients) {
    console.log(`[TEST MODE] Using override recipients: ${testConfig.overrideRecipients.join(', ')}`);
    return {
      volunteerEmail: (volunteer && volunteer.email) ? testConfig.overrideRecipients.join(', ') : null,
      memberEmail: memberEmail ? testConfig.overrideRecipients.join(', ') : null,
      volunteer,
      memberName: requestData.memberName,
      intendedRecipients,
      isTestMode: true,
    };
  }

  return {
    volunteerEmail: (volunteer && volunteer.email) ? volunteer.email : null,
    memberEmail: memberEmail || null,
    volunteer,
    memberName: requestData.memberName,
    intendedRecipients: null,
    isTestMode: false,
  };
}

// Reminders go to the assigned volunteer and the member (member added
// 2026-07-24 when the customer supplied a member-facing template). Callers
// must have already run shouldSkipReminder, so volunteerPersonId is guaranteed
// non-null here. The member send is best-effort: memberEmail is null when the
// member has no email, and the branch skips that send. An unreachable
// volunteer fails the whole event (matching the confirmed branch) - the member
// template lists the provider's contact info, so there is nothing useful to
// send the member without one.
async function resolveRecipientsForReminder(requestData) {
  const testConfig = getTestConfig();

  const volunteer = await getPerson(requestData.volunteerPersonId);

  if (!volunteer || !volunteer.email) {
    console.warn(`Volunteer person not found or has no email: ${requestData.volunteerPersonId}`);
    return {
      volunteerEmail: null,
      memberEmail: null,
      volunteer,
      memberName: requestData.memberName,
      intendedRecipients: null,
      isTestMode: !!testConfig.overrideRecipients,
    };
  }

  const memberEmail = requestData.memberEmail;

  const intendedRecipients = [{ fullName: volunteer.fullName, email: volunteer.email }];
  if (memberEmail) {
    intendedRecipients.push({ fullName: requestData.memberName, email: memberEmail });
  }

  if (testConfig.overrideRecipients) {
    console.log(`[TEST MODE] Using override recipients: ${testConfig.overrideRecipients.join(', ')}`);
    return {
      volunteerEmail: testConfig.overrideRecipients.join(', '),
      // Only redirect a member send to the test recipients when the member
      // actually has an email in prod; otherwise keep it null so test mode
      // mirrors prod (which skips the member send) instead of fabricating an
      // extra email and recording a member recipient prod would never notify.
      memberEmail: memberEmail ? testConfig.overrideRecipients.join(', ') : null,
      volunteer,
      memberName: requestData.memberName,
      intendedRecipients,
      isTestMode: true,
    };
  }

  return {
    volunteerEmail: volunteer.email,
    memberEmail: memberEmail || null,
    volunteer,
    memberName: requestData.memberName,
    intendedRecipients: null,
    isTestMode: false,
  };
}

async function pollOnce() {
  const events = await getPendingEmailEvents();

  if (events.length === 0) {
    console.log(`[${new Date().toISOString()}] No pending notification events`);
    return;
  }

  console.log(`[${new Date().toISOString()}] Found ${events.length} pending notification event(s)`);

  let sent = 0;
  let failed = 0;

  for (const event of events) {
    try {
      console.log(`[${new Date().toISOString()}] Processing event #${event.id} (${event.eventType}) for SR #${event.serviceRequestId}`);

      if (event.eventType === 'enroll_ineligible') {
        // Payload-driven event: no service request. mysql2 usually parses the
        // JSON column to an object already; tolerate a string for safety.
        const payload = typeof event.payload === 'string'
          ? JSON.parse(event.payload)
          : (event.payload || {});
        if (!payload.email) {
          console.error(`enroll_ineligible event #${event.id} has no payload email`);
          await markNotificationFailed(event.id);
          failed++;
          continue;
        }
        const testConfig = getTestConfig();
        const to = testConfig.overrideRecipients ? testConfig.overrideRecipients.join(', ') : payload.email;
        const subject = buildSubject('Village Green enrollment', !!testConfig.overrideRecipients);
        let html = buildEnrollIneligibleTemplate({ firstName: payload.firstName });
        if (testConfig.overrideRecipients) {
          html = applyEnrollTestBanner(html, payload.email);
        }
        const result = await sendEmail({ to, subject, html, kind: event.eventType });
        if (result.success) {
          console.log(`[${new Date().toISOString()}] Enrollment ineligible email sent`);
          await markNotificationSent(event.id, []);
          sent++;
        } else {
          console.error(`[${new Date().toISOString()}] Failed to send enrollment ineligible email: ${result.error}`);
          await markNotificationFailed(event.id);
          failed++;
        }
        continue;
      }

      if (event.eventType === 'member_welcome') {
        // Payload-driven event: no service request. Enqueued by the VG app
        // when the membership coordinator activates a membership.
        const payload = typeof event.payload === 'string'
          ? JSON.parse(event.payload)
          : (event.payload || {});
        if (!payload.memberPersonId) {
          console.error(`member_welcome event #${event.id} has no payload memberPersonId`);
          await markNotificationFailed(event.id);
          failed++;
          continue;
        }
        // Look the person up at send time so the email uses fresh name/email
        // (and the village for the confirmation sentence).
        const person = await getPerson(payload.memberPersonId);
        if (!person || !person.email) {
          console.error(`member_welcome event #${event.id}: person ${payload.memberPersonId} not found or has no email`);
          await markNotificationFailed(event.id);
          failed++;
          continue;
        }
        const testConfig = getTestConfig();
        const to = testConfig.overrideRecipients ? testConfig.overrideRecipients.join(', ') : person.email;
        const subject = buildSubject('Welcome to The Village Common of Rhode Island!', !!testConfig.overrideRecipients);
        let html = buildMemberWelcomeTemplate({
          firstName: getFirstName(person.fullName),
          villageName: person.villageName,
        });
        if (testConfig.overrideRecipients) {
          html = applyEnrollTestBanner(html, person.email);
        }
        const result = await sendEmail({ to, subject, html, kind: event.eventType, inlineImages: [WELCOME_LOGO] });
        if (result.success) {
          console.log(`[${new Date().toISOString()}] Member welcome email sent to person #${person.id}`);
          await markNotificationSent(event.id, [person.id]);
          sent++;
        } else {
          console.error(`[${new Date().toISOString()}] Failed to send member welcome email: ${result.error}`);
          await markNotificationFailed(event.id);
          failed++;
        }
        continue;
      }

      const requestData = await getServiceRequest(event.serviceRequestId);

      if (!requestData) {
        console.error(`Service request not found: ${event.serviceRequestId}`);
        await failRequestEvent(event, 'request not found');
        failed++;
        continue;
      }

      // Pending rows are durable, so re-check at send time (as reminders do).
      // Filled or cancelled comes first: that is a normal outcome, not a miss.
      if (isNudge(event.eventType)) {
        if (requestData.status !== 'Open') {
          console.log(`[${new Date().toISOString()}] SR #${requestData.id} is ${requestData.status}; skipping ${event.eventType}`);
          await markNotificationSent(event.id, []);
          sent++;
          continue;
        }
        if (nudgeExpired(event)) {
          console.warn(`[${new Date().toISOString()}] SR #${requestData.id}: too late to send ${event.eventType}`);
          await failRequestEvent(event, 'too late to send');
          failed++;
          continue;
        }
      }

      const routing = deriveRecipientsForEvent(event.eventType, requestData);
      const recipientPersonIds = [];

      // Legacy service requests carry a requestNumber from the old system that
      // volunteers recognize; show it in the subject when present, otherwise the
      // new database id.
      const subjectNumber = requestData.requestNumber || requestData.id;

      if (routing.sendToBccVolunteers) {
        const recipients = await resolveRecipientsForOpenRequest(requestData);
        if (recipients && recipients.suppressed) {
          console.log(`[${new Date().toISOString()}] Open request ${subjectNumber}: every volunteer in the pool is paused; no email sent`);
          await markNotificationSent(event.id, []);
          sent++;
        } else if (recipients) {
          const { subject, description: openDescription } = await buildOpenSubjectAndDescription({
            subjectNumber,
            memberName: requestData.memberName,
            serviceDate: requestData.serviceDate,
            description: requestData.description,
            serviceRequestId: event.serviceRequestId,
            requestNumber: requestData.requestNumber,
            isTestMode: recipients.isTestMode,
            getPriorOpenCountFn: getPriorOpenCount,
            isLastChance: event.eventType === 'last_chance',
          });
          const openRequestData = openDescription !== requestData.description
            ? { ...requestData, description: openDescription }
            : requestData;
          const html = getOpenRequestTemplate(requestData.serviceName, 'Volunteer', openRequestData);
          let finalHtml = html;
          if (recipients.isTestMode) {
            const intendedStr = (recipients.intendedVolunteers || [])
              .map(v => `${v.fullName} (${v.email})`).join('<br>');
            finalHtml = applyTestBanner(html, intendedStr);
          }
          const result = await sendEmail({ bcc: recipients.bcc, subject, html: finalHtml, kind: event.eventType });
          if (result.success) {
            console.log(`[${new Date().toISOString()}] Email sent: ${subject}`);
            recipientPersonIds.push(...recipients.resolvedVolunteers.map(v => v.id));
            await markNotificationSent(event.id, recipientPersonIds);
            sent++;
          } else {
            console.error(`[${new Date().toISOString()}] Failed to send email: ${result.error}`);
            await failRequestEvent(event, result.error);
            failed++;
          }
        } else {
          await failRequestEvent(event, 'no volunteers to email');
          failed++;
        }

      } else if (routing.sendToVolunteer && event.eventType === 'confirmed') {
        const recipients = await resolveRecipientsForConfirmedRequest(requestData);
        if (recipients) {
          const baseSubject = `SR Conf #${subjectNumber}-For ${requestData.memberName}-Service Date: ${formatDateForSubject(requestData.serviceDate)}`;
          const subject = buildSubject(baseSubject, recipients.isTestMode);
          const volunteerHtml = getConfirmedRequestTemplate(requestData.serviceName, getFirstName(recipients.volunteer.fullName), requestData);
          const memberHtml = getMemberConfirmedTemplate(requestData.serviceName, getFirstName(recipients.memberName), recipients.volunteer, requestData);

          let finalVolunteerHtml = volunteerHtml;
          let finalMemberHtml = memberHtml;
          if (recipients.isTestMode) {
            // Each email's banner should name only its own actual intended
            // recipient, not the combined list of everyone notified for this event.
            const [volunteerIntended, memberIntended] = recipients.intendedRecipients || [];
            if (volunteerIntended) {
              finalVolunteerHtml = applyTestBanner(volunteerHtml, `${volunteerIntended.fullName} (${volunteerIntended.email})`);
            }
            if (memberIntended) {
              finalMemberHtml = applyTestBanner(memberHtml, `${memberIntended.fullName} (${memberIntended.email})`);
            }
          }

          const volunteerResult = await sendEmail({ to: recipients.volunteerEmail, subject, html: finalVolunteerHtml, kind: event.eventType });
          if (volunteerResult.success) {
            console.log(`[${new Date().toISOString()}] Volunteer email sent: ${subject}`);
            recipientPersonIds.push(recipients.volunteer.id);
          } else {
            console.error(`[${new Date().toISOString()}] Failed to send volunteer email: ${volunteerResult.error}`);
          }

          if (recipients.memberEmail) {
            const memberResult = await sendEmail({ to: recipients.memberEmail, subject, html: finalMemberHtml, kind: event.eventType });
            if (memberResult.success) {
              console.log(`[${new Date().toISOString()}] Member email sent: ${subject}`);
              if (requestData.memberPersonId) recipientPersonIds.push(Number(requestData.memberPersonId));
            } else {
              console.error(`[${new Date().toISOString()}] Failed to send member email: ${memberResult.error}`);
            }
          }

          if (volunteerResult.success) {
            await markNotificationSent(event.id, recipientPersonIds);
            sent++;
          } else {
            await markNotificationFailed(event.id);
            failed++;
          }
        } else {
          await markNotificationFailed(event.id);
          failed++;
        }

      } else if (event.eventType === 'cancelled') {
        const recipients = await resolveRecipientsForCancelledRequest(requestData);
        const baseSubject = `SR Cancel #${subjectNumber}-For ${requestData.memberName}-Service Date: ${formatDateForSubject(requestData.serviceDate)}`;
        const subject = buildSubject(baseSubject, recipients.isTestMode);

        // Each email's banner should name only its own actual intended
        // recipient, not the combined list of everyone notified for this event.
        const volunteerIntended = recipients.volunteer
          ? (recipients.intendedRecipients || []).find(r => r.email === recipients.volunteer.email)
          : null;
        const memberIntended = (recipients.intendedRecipients || []).find(r => r.fullName === recipients.memberName);

        let anySuccess = false;

        if (routing.sendToVolunteer && recipients.volunteerEmail) {
          const html = buildCancelledTemplate(getFirstName(recipients.volunteer.fullName), requestData);
          const finalHtml = recipients.isTestMode && volunteerIntended
            ? applyTestBanner(html, `${volunteerIntended.fullName} (${volunteerIntended.email})`)
            : html;
          const result = await sendEmail({ to: recipients.volunteerEmail, subject, html: finalHtml, kind: event.eventType });
          if (result.success) {
            console.log(`[${new Date().toISOString()}] Volunteer cancellation email sent: ${subject}`);
            recipientPersonIds.push(recipients.volunteer.id);
            anySuccess = true;
          } else {
            console.error(`[${new Date().toISOString()}] Failed to send volunteer cancellation email: ${result.error}`);
          }
        }

        if (routing.sendToMember && recipients.memberEmail) {
          const html = buildMemberCancelledTemplate(getFirstName(recipients.memberName), requestData);
          const finalHtml = recipients.isTestMode && memberIntended
            ? applyTestBanner(html, `${memberIntended.fullName} (${memberIntended.email})`)
            : html;
          const result = await sendEmail({ to: recipients.memberEmail, subject, html: finalHtml, kind: event.eventType });
          if (result.success) {
            console.log(`[${new Date().toISOString()}] Member cancellation email sent: ${subject}`);
            if (requestData.memberPersonId) recipientPersonIds.push(Number(requestData.memberPersonId));
            anySuccess = true;
          } else {
            console.error(`[${new Date().toISOString()}] Failed to send member cancellation email: ${result.error}`);
          }
        }

        if (anySuccess) {
          await markNotificationSent(event.id, recipientPersonIds);
          sent++;
        } else {
          console.warn(`[${new Date().toISOString()}] SR #${requestData.id} cancelled but no recipients could be emailed`);
          await markNotificationFailed(event.id);
          failed++;
        }

      } else if (event.eventType === 'reminder') {
        if (shouldSkipReminder(requestData)) {
          console.log(`[${new Date().toISOString()}] SR #${requestData.id} is ${requestData.status} with volunteer ${requestData.volunteerPersonId || 'none'}; skipping reminder`);
          await markNotificationSent(event.id, []);
          sent++;
          continue;
        }

        // Two recipients, confirmed-branch semantics: the volunteer send gates
        // the event outcome; the member send is best-effort.
        const recipients = await resolveRecipientsForReminder(requestData);

        if (!recipients.volunteerEmail) {
          console.warn(`[${new Date().toISOString()}] SR #${requestData.id} reminder has no reachable volunteer`);
          await markNotificationFailed(event.id);
          failed++;
          continue;
        }

        const baseSubject = `SR Reminder #${subjectNumber}-For ${requestData.memberName}-Service Date: ${formatDateForSubject(requestData.serviceDate)}`;
        const subject = buildSubject(baseSubject, recipients.isTestMode);

        const volunteerHtml = buildReminderTemplate(getFirstName(recipients.volunteer.fullName), requestData);
        const memberHtml = buildMemberReminderTemplate(getFirstName(recipients.memberName), recipients.volunteer, requestData);

        let finalVolunteerHtml = volunteerHtml;
        let finalMemberHtml = memberHtml;
        if (recipients.isTestMode) {
          // Each email's banner should name only its own actual intended
          // recipient, not the combined list of everyone notified for this event.
          const [volunteerIntended, memberIntended] = recipients.intendedRecipients || [];
          if (volunteerIntended) {
            finalVolunteerHtml = applyTestBanner(volunteerHtml, `${volunteerIntended.fullName} (${volunteerIntended.email})`);
          }
          if (memberIntended) {
            finalMemberHtml = applyTestBanner(memberHtml, `${memberIntended.fullName} (${memberIntended.email})`);
          }
        }

        const volunteerResult = await sendEmail({ to: recipients.volunteerEmail, subject, html: finalVolunteerHtml, kind: event.eventType });
        if (volunteerResult.success) {
          console.log(`[${new Date().toISOString()}] Volunteer reminder email sent: ${subject}`);
          recipientPersonIds.push(recipients.volunteer.id);
        } else {
          console.error(`[${new Date().toISOString()}] Failed to send volunteer reminder email: ${volunteerResult.error}`);
        }

        if (recipients.memberEmail) {
          const memberResult = await sendEmail({ to: recipients.memberEmail, subject, html: finalMemberHtml, kind: event.eventType });
          if (memberResult.success) {
            console.log(`[${new Date().toISOString()}] Member reminder email sent: ${subject}`);
            if (requestData.memberPersonId) recipientPersonIds.push(Number(requestData.memberPersonId));
          } else {
            console.error(`[${new Date().toISOString()}] Failed to send member reminder email: ${memberResult.error}`);
          }
        }

        if (volunteerResult.success) {
          await markNotificationSent(event.id, recipientPersonIds);
          sent++;
        } else {
          await markNotificationFailed(event.id);
          failed++;
        }

      } else {
        console.warn(`[${new Date().toISOString()}] Unknown eventType=${event.eventType}`);
        await markNotificationFailed(event.id);
        failed++;
      }

    } catch (error) {
      console.error(`[${new Date().toISOString()}] Error processing event ${event.id}:`, error.message);
      await failRequestEvent(event, error.message);
      failed++;
    }
  }

  console.log(`[${new Date().toISOString()}] Poll complete: ${sent} sent, ${failed} failed`);
}

module.exports = { pollOnce, resolveRecipientsForOpenRequest, deriveRecipientsForEvent, getSubjectOrdinal, getBodyOrdinalPrefix, buildSubject, buildOpenSubjectAndDescription, shouldSkipReminder, isNudge, nudgeExpired, WELCOME_LOGO };
