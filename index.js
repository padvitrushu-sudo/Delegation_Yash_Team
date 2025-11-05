const functions = require("firebase-functions");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");
const { GoogleGenAI } = require("@google/genai");

// Initialize Firebase Admin SDK
admin.initializeApp();
const db = admin.firestore();

// --- Configuration ---
// Get secure environment configuration for email and Gemini API key
// These are set using the Firebase CLI:
// firebase functions:config:set gmail.email="your-email@gmail.com"
// firebase functions:config:set gmail.password="your-16-character-app-password"
// firebase functions:config:set gemini.key="your-gemini-api-key"
const gmailEmail = functions.config().gmail.email;
const gmailPassword = functions.config().gmail.password;
const geminiApiKey = functions.config().gemini.key;

// Set up the email transporter using Nodemailer
const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: gmailEmail,
    pass: gmailPassword,
  },
});

// Initialize the Google GenAI client
const ai = new GoogleGenAI({ apiKey: geminiApiKey });

/**
 * Generates email content using the Gemini API.
 * @param {object} task - The task data object from Firestore.
 * @param {string} emailType - The type of email to generate ('creation' or 'reminder').
 * @returns {Promise<{subject: string, body: string}>} The email subject and body.
 */
async function generateEmailContent(task, emailType) {
  const { title, description, assignee, delegator } = task;
  const now = new Date();
  const dueDate = new Date(task.dueDate);
  const hoursRemaining = Math.round((dueDate - now) / (1000 * 60 * 60));

  let prompt;
  if (emailType === "creation") {
    prompt = `
      Generate a professional and encouraging email for a new task assignment.
      The output must be a valid JSON object with "emailSubject" and "emailBody" keys.
      The subject should start with "New Task Assigned:".
      The body should be polite, clear, include all task details, and be formatted with newlines.
      - Delegator: ${delegator.name}
      - Assignee: ${assignee.name}
      - Task Title: ${title}
      - Task Description: ${description || "No description provided."}
      - Due Date: ${dueDate.toLocaleString("en-US")}
    `;
  } else { // It's a reminder
    prompt = `
      Generate a professional and friendly reminder email for an upcoming task deadline.
      The output must be a valid JSON object with "emailSubject" and "emailBody" keys.
      The subject should start with "Task Reminder:".
      The body should be encouraging, clearly state the task title, and mention it's due in approximately ${hoursRemaining} hours.
      - Delegator: ${delegator.name}
      - Assignee: ${assignee.name}
      - Task Title: ${title}
      - Due Date: ${dueDate.toLocaleString("en-US")}
    `;
  }

  try {
    const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ parts: [{ text: prompt }] }],
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              emailSubject: { type: "STRING" },
              emailBody: { type: "STRING" },
            },
          },
        },
    });

    const jsonText = response.text.trim();
    const parsed = JSON.parse(jsonText);
    return { subject: parsed.emailSubject, body: parsed.emailBody };
  } catch (error) {
    functions.logger.error("Error calling Gemini API:", error);
    // Fallback to a simple template if API fails
    if (emailType === "creation") {
        return {
            subject: `New Task Assigned: ${title}`,
            body: `Hello ${assignee.name},\n\nA new task has been assigned to you by ${delegator.name}.\n\nTitle: ${title}\nDescription: ${description}\nDue Date: ${dueDate.toLocaleString("en-US")}\n\nPlease review and begin work at your earliest convenience.\n\nBest regards,\n${delegator.name}`
        };
    } else {
        return {
            subject: `Task Reminder: ${title}`,
            body: `Hello ${assignee.name},\n\nThis is a friendly reminder that the following task is due soon:\n\nTitle: ${title}\nDue Date: ${dueDate.toLocaleString("en-US")} (in approximately ${hoursRemaining} hours).\n\nBest regards,\n${delegator.name}`
        };
    }
  }
}

/**
 * NOTE: This function is commented out because the initial task creation email
 * is now handled by a Google Form -> Google Sheet -> Google Apps Script workflow.
 * Submitting the pre-filled Google Form triggers the email.
 * This function can be re-enabled if you want to switch back to fully
 * automated emails directly from the app without the Google Form step.
 *
exports.sendTaskCreationEmail = functions.firestore
  .document("tasks/{taskId}")
  .onCreate(async (snap, context) => {
    const task = snap.data();
    functions.logger.log(`New task created: ${task.title}. Sending notification.`);

    const { subject, body } = await generateEmailContent(task, "creation");

    const mailOptions = {
      from: `Ginza Task Delegator <${gmailEmail}>`,
      to: task.assignee.email,
      subject: subject,
      text: body,
    };

    try {
      await transporter.sendMail(mailOptions);
      functions.logger.log("New task email sent successfully to:", task.assignee.email);
    } catch (error) {
      functions.logger.error("Error sending new task email:", error);
    }
  });
*/

/**
 * Scheduled Cloud Function to send reminders for upcoming tasks.
 * Runs every hour.
 */
exports.sendScheduledReminders = functions.pubsub
  .schedule("every 1 hours")
  .onRun(async (context) => {
    const now = new Date();
    const twentyFourHoursFromNow = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    // Query for tasks that are not completed, have reminders enabled, and are due within 24 hours.
    const querySnapshot = await db.collection("tasks")
      .where("status", "in", ["Pending", "In Progress"])
      .where("remindersEnabled", "==", true)
      .where("dueDate", "<=", twentyFourHoursFromNow.toISOString())
      .get();

    if (querySnapshot.empty) {
      functions.logger.log("No upcoming tasks requiring reminders.");
      return null;
    }

    functions.logger.log(`Found ${querySnapshot.size} potential tasks for reminders.`);

    const promises = [];
    querySnapshot.forEach((doc) => {
      const task = { id: doc.id, ...doc.data() };
      const dueDate = new Date(task.dueDate);
      const hoursUntilDue = (dueDate - now) / (1000 * 60 * 60);

      const reminderChecks = [
        { hours: 1, flag: "1h" },
        { hours: 11, flag: "11h" },
        { hours: 24, flag: "24h" },
      ];
      
      let updatePayload = {};

      for (const check of reminderChecks) {
         // Check if the due date is within the window AND a reminder hasn't been sent for this window yet
        if (hoursUntilDue <= check.hours && !task.remindersSent?.[check.flag]) {
          functions.logger.log(`Task "${task.title}" is due in ~${Math.round(hoursUntilDue)} hours. Sending ${check.hours}h reminder.`);

          const promise = generateEmailContent(task, "reminder").then(({ subject, body }) => {
            const mailOptions = {
              from: `Ginza Task Delegator <${gmailEmail}>`,
              to: task.assignee.email,
              subject,
              text: body,
            };
            return transporter.sendMail(mailOptions);
          });
          
          promises.push(promise);

          // Mark this reminder as sent in our update payload
          updatePayload[`remindersSent.${check.flag}`] = true;
        }
      }
      
      // If we have reminders to send for this task, we also need to update the doc in Firestore
      if(Object.keys(updatePayload).length > 0) {
        promises.push(db.collection('tasks').doc(task.id).update(updatePayload));
      }
    });

    await Promise.all(promises);
    return null;
  });