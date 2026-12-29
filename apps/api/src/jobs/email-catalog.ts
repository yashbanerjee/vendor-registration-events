import { formatBrandName } from "@vmp/shared";

export type EmailTemplateKey =
  | "invitation"
  | "invitation-changed"
  | "reminder"
  | "correction"
  | "invitation-admin"
  | "correction-admin"
  | "credentials"
  | "password-reset"
  | "self-registration"
  | "stand-clash-admin"
  | "approved"
  | "approved-admin"
  | "rejected"
  | "rejected-admin"
  | "submission-ack"
  | "submission-admin"
  | "packet"
  | "packet-assign"
  | "packet-reupload"
  | "packet-urgent"
  | "packet-submitted-admin"
  | "material-specification"
  | "material-specification-reupload"
  | "material-specification-submitted-admin"
  | "national-address-pdf-received-admin"
  | "power-deadline"
  | "render-deadline"
  | "power-render-deadline"
  | "invitations-queued";

export type EmailTemplateAudience = "vendor" | "admin";

export type EmailTemplateCopy = {
  subject: string;
  title: string;
  body: string;
  actionLabel: string;
};

export type EmailTemplateDefinition = EmailTemplateCopy & {
  key: EmailTemplateKey;
  label: string;
  description: string;
  audience: EmailTemplateAudience;
  variables: { key: string; label: string }[];
};

export type EmailTemplateOverrides = Partial<Record<EmailTemplateKey, Partial<EmailTemplateCopy>>>;

export const EMAIL_TEMPLATES: EmailTemplateDefinition[] = [
  {
    key: "invitation",
    label: "Contractor account & document submission",
    description: "Sent when an organizer taps Send mail — combines contractor account details (including temporary password) with the mandatory documents submission request.",
    audience: "vendor",
    actionLabel: "Submission Link",
    subject: "{{exhibitionName}} | Mandatory Documents Submission – Action Required",
    title: "DOCUMENT SUBMISSION REQUEST",
    body: "Dear {{companyName}},\n\nGreetings!\n\nWe are pleased to inform you that your contractor account has been successfully created for {{exhibitionName}}.\n\nPlease find your account details and document submission link below.\n\nContractor Account Details\n• Exhibition Name: {{exhibitionName}}\n• Contractor Company Name: {{companyName}}\n• Contractor ID: {{vendorId}}\n• Login Email: {{email}}\n{{passwordLine}}• Contractor Login Link: {{portal}}\n\n{{loginInstructions}}\n\nPlease keep your login credentials confidential and do not share them with unauthorized persons.\n\nDOCUMENT SUBMISSION REQUEST\nPlease proceed with uploading the required documents through the portal to complete your submission.\n\nUse the secure submission link below (or the button in this email):\n{{link}}\n\nThank you for your participation in {{exhibitionName}}.\n\nBest regards,\nExhibition Support Team\n{{exhibitionName}}",
    variables: [
      { key: "companyName", label: "Contractor name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "email", label: "Login email" },
      { key: "password", label: "Temporary password" },
      { key: "passwordLine", label: "Temporary password line" },
      { key: "loginInstructions", label: "Login instructions" },
      { key: "portal", label: "Contractor login URL" },
      { key: "vendorId", label: "Contractor ID / reference" },
      { key: "intro", label: "Invitation intro" },
      { key: "link", label: "Submission link" },
      { key: "invitationHours", label: "Hours until expiry" },
      { key: "actorName", label: "Sender name" },
    ],
  },
  {
    key: "invitation-changed",
    label: "Form changed",
    description: "Sent when an organizer replaces the assigned form.",
    audience: "vendor",
    actionLabel: "Open invitation",
    subject: "Complete {{formName}} for {{exhibitionName}}",
    title: "Complete {{formName}} for {{exhibitionName}}",
    body: "{{intro}}\n\nThe form is here:\n{{link}}\n\nThis invitation expires in {{invitationHours}} hours.",
    variables: [
      { key: "companyName", label: "Vendor name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "intro", label: "Change intro" },
      { key: "link", label: "Invitation link" },
      { key: "invitationHours", label: "Hours until expiry" },
      { key: "actorName", label: "Sender name" },
    ],
  },
  {
    key: "reminder",
    label: "Submission deadline reminder",
    description: "Submission Deadline Reminder Email — sent when an organizer reminds a contractor that the submission deadline is approaching.",
    audience: "vendor",
    actionLabel: "Complete submission",
    subject: "Reminder: Upcoming Submission Deadline – {{deadline}}",
    title: "Reminder: Upcoming Submission Deadline – {{deadline}}",
    body: "Dear {{companyName}},\n\nThis is a friendly reminder that your contractor submission is still pending.\n\nKindly complete and submit all required information and documents before {{deadline}} to ensure timely review and approval by our administration team.\n\nPlease note that submissions received after the deadline may affect your participation in the exhibition.\n\nWe kindly request your immediate attention and cooperation to avoid any delays.\n\nThank you for your support.\n\nBest regards,\nExhibition Administration Team\n{{exhibitionName}}",
    variables: [
      { key: "companyName", label: "Contractor name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Exhibition name" },
      { key: "deadline", label: "Submission deadline" },
      { key: "intro", label: "Reminder intro" },
      { key: "link", label: "Form link" },
      { key: "invitationHours", label: "Hours until expiry" },
    ],
  },
  {
    key: "correction",
    label: "Submission corrections required",
    description: "Submission Corrections Required Email — sent when admin asks a contractor to correct specific fields.",
    audience: "vendor",
    actionLabel: "Update submission",
    subject: "Action Required: Corrections to Your Submission – {{exhibitionName}}",
    title: "Action Required: Corrections to Your Submission – {{exhibitionName}}",
    body: "Dear {{companyName}},\n\nGreetings from the Exhibition Admin Team.\n\nFollowing our review of your submission for {{exhibitionName}}, we would like to inform you that certain information requires correction or updating before your submission can be approved.\n\n1. Review Comments\nPlease review the following notes provided by our Admin Team:\n{{intro}}\n\n2. Fields Requiring Correction\nPlease update only the fields listed below:\n\nNo.  Field Name  Required Correction / Admin Notes\n{{fieldList}}\n\n3. Secure Form Update Link\nPlease use the secure link below to access your pre-filled submission form:\nSecure Update Link: {{link}}\n\nPlease note:\n• Your previously submitted information has been retained.\n• Only the fields identified for correction have been unlocked for editing.\n• All other fields will remain locked and cannot be modified.\n• Please review the updated information carefully before resubmitting.\n\n4. Resubmission Deadline\nKindly complete the required corrections and resubmit your form by:\nDeadline: {{deadline}}\n\nOnce resubmitted, the Exhibition Admin Team will review the updated information and notify you of the outcome.\n\nIf you require any clarification regarding the requested corrections, please contact the Exhibition Admin Team.\n\nThank you for your cooperation.\n\nBest regards,\nExhibition Administration Team\n{{exhibitionName}}",
    variables: [
      { key: "companyName", label: "Contractor name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Exhibition name" },
      { key: "fieldCount", label: "Number of fields" },
      { key: "fieldCountPlural", label: "Plural s (empty or s)" },
      { key: "intro", label: "Review comments summary" },
      { key: "fieldList", label: "Fields requiring correction" },
      { key: "link", label: "Secure update link" },
      { key: "deadline", label: "Resubmission deadline" },
      { key: "invitationHours", label: "Hours until expiry" },
    ],
  },
  {
    key: "invitation-admin",
    label: "Invitation notice (admin)",
    description: "Sent to organizers when a vendor invitation goes out.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "Invitation sent to {{companyName}}",
    title: "Invitation sent",
    body: "{{companyName}} ({{companyEmail}}) received this request. The invitation link was sent only to the vendor.",
    variables: [
      { key: "companyName", label: "Vendor name" },
      { key: "companyEmail", label: "Vendor email" },
    ],
  },
  {
    key: "correction-admin",
    label: "Correction notice (admin)",
    description: "Sent to organizers when a correction request is emailed.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "Corrections sent to {{companyName}}",
    title: "Corrections sent",
    body: "{{companyName}} ({{companyEmail}}) received this request. The invitation link was sent only to the vendor.",
    variables: [
      { key: "companyName", label: "Vendor name" },
      { key: "companyEmail", label: "Vendor email" },
    ],
  },
  {
    key: "credentials",
    label: "Contractor account creation",
    description: "Legacy contractor account template. Account details are now included in the Send mail invitation.",
    audience: "vendor",
    actionLabel: "Contractor login",
    subject: "Contractor Account Creation – {{exhibitionName}}",
    title: "Contractor Account Creation – {{exhibitionName}}",
    body: "Dear {{companyName}},\n\nGreetings!\n\nWe are pleased to inform you that your contractor account has been successfully created for {{exhibitionName}}.\n\nPlease find your login credentials below:\n\nContractor Account Details\n• Exhibition Name: {{exhibitionName}}\n• Contractor Company Name: {{companyName}}\n• Contractor ID: {{vendorId}}\n• Login Email: {{email}}\n• Temporary Password: {{password}}\n• Contractor Login Link: {{portal}}\n\nLogin Instructions:\n1. Click on the Contractor Login Link above.\n2. Enter your Login Email and Temporary Password.\n3. Change your temporary password when prompted.\n4. Complete the required contractor information and registration process.\n\nPlease keep your login credentials confidential and do not share them with unauthorized persons.\n\nShould you require any assistance or encounter any login issues, please contact our support team.\n\nThank you for your participation in {{exhibitionName}}.\n\nBest regards,\nExhibition Support Team\n{{exhibitionName}}",
    variables: [
      { key: "portal", label: "Contractor login URL" },
      { key: "email", label: "Login email" },
      { key: "password", label: "Temporary password" },
      { key: "companyName", label: "Contractor company name" },
      { key: "vendorId", label: "Contractor ID / reference" },
      { key: "exhibitionName", label: "Exhibition name" },
    ],
  },
  {
    key: "password-reset",
    label: "Forgot password",
    description: "Sent when someone asks to reset a password.",
    audience: "vendor",
    actionLabel: "Reset password",
    subject: "Forgot Password Reset Link",
    title: "Forgot Password Reset Link",
    body: "Dear {{userName}},\n\nGreetings!\n\nWe received a request to reset your password.\n\nPlease click the link below to create a new password:\n{{link}}\n\nFor security reasons, this link will expire in {{expiryText}}.\n\nIf you did not request a password reset, please ignore this email.\n\nBest regards,\nExhibition Support Team\n{{exhibitionName}}",
    variables: [
      { key: "link", label: "Reset link" },
      { key: "userName", label: "User name" },
      { key: "expiryText", label: "Link expiry text" },
      { key: "exhibitionName", label: "Exhibition / organization name" },
    ],
  },
  {
    key: "self-registration",
    label: "Self-registration welcome",
    description: "Sent automatically when a vendor creates an account through a universal registration link.",
    audience: "vendor",
    actionLabel: "Start filling your form",
    subject: "Your account was created successfully – {{exhibitionName}}",
    title: "Your account was created successfully",
    body: "Dear {{contactName}},\n\nYour account has been created successfully.\n\nYou can now start filling the form assigned to you for {{exhibitionName}}.\n\n• Form: {{formName}}\n• Login email: {{email}}\n• Portal: {{portal}}\n\nUse the button below to open your assigned form and complete your submission.\n\nBest regards,\nExhibition Support Team\n{{exhibitionName}}",
    variables: [
      { key: "contactName", label: "Vendor contact name" },
      { key: "companyName", label: "Company name" },
      { key: "email", label: "Login email" },
      { key: "formName", label: "Assigned form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "link", label: "Assigned form URL" },
      { key: "portal", label: "Vendor portal URL" },
    ],
  },
  {
    key: "stand-clash-admin",
    label: "Stand already registered (admin alert)",
    description: "Sent to organizers when someone tries to register with a stand number that another contractor already holds.",
    audience: "admin",
    actionLabel: "Open contractors",
    subject: "Stand number already registered – {{standNumbers}}",
    title: "Registration blocked: stand already taken",
    body: "Hello,\n\nA new contractor tried to register using a stand number that is already registered.\n\nTaken stand number(s): {{standNumbers}}\nAlready registered contractor(s): {{existingContractors}}\n\nDetails entered on the registration form:\n• Name: {{contactName}}\n• Contractor company: {{companyName}}\n• Email: {{email}}\n• Mobile: {{phone}}\n• Stand(s) & sponsor(s): {{attemptedStands}}\n• Exhibition: {{exhibitionName}}\n• Form: {{formName}}\n\nTheir account was not created. Please follow up if needed.\n\nBest regards,\nContractor portal",
    variables: [
      { key: "standNumbers", label: "Taken stand numbers" },
      { key: "existingContractors", label: "Existing contractors for those stands" },
      { key: "contactName", label: "New registrant name" },
      { key: "companyName", label: "New registrant company" },
      { key: "email", label: "New registrant email" },
      { key: "phone", label: "New registrant mobile" },
      { key: "attemptedStands", label: "Stands and sponsors they entered" },
      { key: "exhibitionName", label: "Exhibition name" },
      { key: "formName", label: "Form name" },
    ],
  },
  {
    key: "approved",
    label: "Submission approved",
    description: "Submission Approved Email — sent to a contractor when its answers are accepted.",
    audience: "vendor",
    actionLabel: "View the approved form",
    subject: "Submission Request Approved – {{exhibitionName}}",
    title: "Submission Request Approved – {{exhibitionName}}",
    body: "Dear {{companyName}},\n\nWe are pleased to inform you that your submission has been reviewed and approved by our administration team.\n\nCongratulations! Your participation has been successfully confirmed.\n\nThank you for your interest in being part of {{exhibitionName}}. We look forward to welcoming you and wish you a successful exhibition.\n\nFor any further information or assistance, please feel free to contact our team.\n\nBest regards,\nExhibition Administration Team\n{{exhibitionName}}",
    variables: [
      { key: "companyName", label: "Contractor name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Exhibition name" },
    ],
  },
  {
    key: "approved-admin",
    label: "Approval notice (admin)",
    description: "Sent to organizers when a submission is approved.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "{{companyName}} was approved",
    title: "Submission approved",
    body: "{{companyName}} was approved for {{formName}} at {{exhibitionName}}.",
    variables: [
      { key: "companyName", label: "Company name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
    ],
  },
  {
    key: "rejected",
    label: "Submission not approved",
    description: "Sent to a company when its answers are rejected.",
    audience: "vendor",
    actionLabel: "View the submission",
    subject: "{{formName}} was not approved",
    title: "Submission not approved",
    body: "Your submission for {{formName}} at {{exhibitionName}} was not approved.\n\n{{reason}}",
    variables: [
      { key: "companyName", label: "Company name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "reason", label: "Rejection reason" },
    ],
  },
  {
    key: "rejected-admin",
    label: "Rejection notice (admin)",
    description: "Sent to organizers when a submission is rejected.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "{{companyName}} was not approved",
    title: "Submission not approved",
    body: "{{companyName}} was not approved for {{formName}}.\n\n{{reason}}",
    variables: [
      { key: "companyName", label: "Company name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "reason", label: "Rejection reason" },
    ],
  },
  {
    key: "submission-ack",
    label: "Submission received",
    description: "Sent to a company after it sends a form.",
    audience: "vendor",
    actionLabel: "View submission",
    subject: "{{subjectLine}}",
    title: "{{subjectLine}}",
    body: "{{bodyText}}",
    variables: [
      { key: "companyName", label: "Company name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "subjectLine", label: "Default subject line" },
      { key: "bodyText", label: "Default body text" },
    ],
  },
  {
    key: "submission-admin",
    label: "Submission notice (admin)",
    description: "Sent to reviewers when a company submits answers.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "{{subjectLine}}",
    title: "{{subjectLine}}",
    body: "{{bodyText}}",
    variables: [
      { key: "companyName", label: "Company name" },
      { key: "formName", label: "Form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "subjectLine", label: "Default subject line" },
      { key: "bodyText", label: "Default body text" },
    ],
  },
  {
    key: "packet",
    label: "New PDF form",
    description: "Sent when a PDF form is added to an event.",
    audience: "vendor",
    actionLabel: "Open your forms",
    subject: "New form for {{exhibitionName}}",
    title: "New form for {{exhibitionName}}",
    body: "{{formName}} was added for {{exhibitionName}}. Sign in and download it from your dashboard. Fill it in, then upload the completed PDF. You can also attach any extra documents with a name.",
    variables: [
      { key: "exhibitionName", label: "Event name" },
      { key: "formName", label: "PDF form name" },
    ],
  },
  {
    key: "packet-assign",
    label: "PDF forms assigned",
    description: "Sent when companies are invited to an event’s PDF forms.",
    audience: "vendor",
    actionLabel: "Open your forms",
    subject: "Forms for {{exhibitionName}}",
    title: "Forms for {{exhibitionName}}",
    body: "{{bodyText}}",
    variables: [
      { key: "exhibitionName", label: "Event name" },
      { key: "formNames", label: "PDF form names" },
      { key: "bodyText", label: "Default body text" },
    ],
  },
  {
    key: "packet-reupload",
    label: "PDF re-upload request",
    description: "Sent when a company must upload a PDF or document again.",
    audience: "vendor",
    actionLabel: "Open your forms",
    subject: "Please re-upload {{itemName}}",
    title: "Please re-upload {{itemName}}",
    body: "{{bodyText}}",
    variables: [
      { key: "itemName", label: "Form or document name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "note", label: "Organizer note" },
      { key: "bodyText", label: "Default body text" },
    ],
  },
  {
    key: "packet-urgent",
    label: "Urgent PDF form request",
    description: "Urgent request for contractors to download, fill, and upload a PDF (for example Electrical Power Supply Order).",
    audience: "vendor",
    actionLabel: "Upload filled PDF now",
    subject: "URGENT: {{formName}} – please submit immediately – {{exhibitionName}}",
    title: "URGENT: {{formName}} required now",
    body: "Dear {{companyName}},\n\nThis is an URGENT request from the {{exhibitionName}} administration team.\n\nPlease download the attached {{formName}}, complete it for your stand(s), and upload the filled PDF through the contractor portal as soon as possible.\n\nAction required:\n1. Download the attached PDF (also available in your portal).\n2. Fill it in completely.\n3. Open the secure upload link below and upload the filled PDF, then press Send.\n\nDelay in submitting this form may affect stand power supply and participation approvals.\n\nThank you for your immediate attention.\n\nBest regards,\nExhibition Administration Team\n{{exhibitionName}}",
    variables: [
      { key: "companyName", label: "Contractor company name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "formName", label: "PDF form name" },
    ],
  },
  {
    key: "packet-submitted-admin",
    label: "PDF form submitted (admin)",
    description: "Sent to organizers when a contractor submits an exhibition PDF form.",
    audience: "admin",
    actionLabel: "Open uploaded PDFs",
    subject: "{{formName}} received from {{companyName}}",
    title: "PDF form submitted",
    body: "{{companyName}} ({{email}}) submitted {{formName}} for {{exhibitionName}}.\n\nStand(s): {{standNumber}}\nSponsor / exhibitor: {{sponsorCompanyName}}\n\nOpen the admin Power orders list to download the filled PDF.",
    variables: [
      { key: "companyName", label: "Contractor company name" },
      { key: "email", label: "Contractor email" },
      { key: "formName", label: "PDF form name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "standNumber", label: "Stand number(s)" },
      { key: "sponsorCompanyName", label: "Sponsor / exhibitor" },
    ],
  },
  {
    key: "material-specification",
    label: "Material specification request",
    description: "Asks contractors to upload the material specification sheet for their stands.",
    audience: "vendor",
    actionLabel: "Upload material specification",
    subject: "Material Specification sheet required – {{exhibitionName}}",
    title: "Material Specification sheet required",
    body: "Dear Contractors,\n\nPlease upload a Material Specification sheet detailing all materials intended to be used in the construction and finishing of your exhibition stands.\n\nThis information must be submitted as soon as possible.\n\nPermission to Build will only be issued upon receipt of this document.\n\nYou can upload PDF only from the contractor portal:\n{{link}}",
    variables: [
      { key: "contactName", label: "Contractor name" },
      { key: "companyName", label: "Contractor company name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "link", label: "Upload link" },
    ],
  },
  {
    key: "material-specification-submitted-admin",
    label: "Material specification submitted",
    description: "Sent when a contractor uploads a material specification sheet.",
    audience: "admin",
    actionLabel: "Open Material Specification",
    subject: "Material Specification received from {{companyName}}",
    title: "Material Specification submitted",
    body: "{{companyName}} submitted a Material Specification sheet for {{exhibitionName}}.\n\nContractor name: {{contactName}}\nEmail: {{email}}\nMobile: {{phone}}\nStand(s): {{standNumber}}\nSponsor / exhibitor: {{sponsorCompanyName}}\nFile: {{filename}}\n\nOpen the admin Material Specification tab to view or download the file:\n{{link}}",
    variables: [
      { key: "companyName", label: "Contractor company name" },
      { key: "contactName", label: "Contractor name" },
      { key: "email", label: "Contractor email" },
      { key: "phone", label: "Mobile number" },
      { key: "standNumber", label: "Stand number(s)" },
      { key: "sponsorCompanyName", label: "Sponsor / exhibitor" },
      { key: "filename", label: "Uploaded file name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "link", label: "Admin Material Specification link" },
    ],
  },
  {
    key: "national-address-pdf-received-admin",
    label: "National Address PDF received",
    description: "Sent when a contractor uploads a National Address PDF.",
    audience: "admin",
    actionLabel: "Open National Address PDF",
    subject: "National Address PDF received from {{companyName}} – stand {{standNumber}}",
    title: "National Address PDF received",
    body: "{{companyName}} uploaded a National Address PDF for {{exhibitionName}}.\n\nUploaded by: {{companyName}}\nContractor name: {{contactName}}\nEmail: {{email}}\nMobile: {{phone}}\nStand: {{standNumber}}\nSponsor / exhibitor: {{sponsorCompanyName}}\nFile: {{filename}}\n\nOpen the admin National Address PDF tab to view or download the file:\n{{link}}",
    variables: [
      { key: "companyName", label: "Contractor company name" },
      { key: "contactName", label: "Contractor name" },
      { key: "email", label: "Contractor email" },
      { key: "phone", label: "Mobile number" },
      { key: "standNumber", label: "Stand number" },
      { key: "sponsorCompanyName", label: "Sponsor / exhibitor" },
      { key: "filename", label: "Uploaded file name" },
      { key: "exhibitionName", label: "Event name" },
      { key: "link", label: "Admin National Address PDF link" },
    ],
  },
  {
    key: "material-specification-reupload",
    label: "Material specification upload again",
    description: "Asks a contractor to upload the material specification sheet again, with the organizer note and reference files.",
    audience: "vendor",
    actionLabel: "Upload material specification",
    subject: "Please upload your Material Specification sheet again – {{exhibitionName}}",
    title: "Please upload your Material Specification sheet again",
    body: "Dear Contractors,\n\nPlease upload your Material Specification sheet again for {{exhibitionName}}.\n\n{{note}}\n\nThis information must be submitted as soon as possible.\n\nPermission to Build will only be issued upon receipt of this document.\n\nReference files from the organizer are attached when provided, and they are also shown in the contractor portal.\n\nYou can upload PDF only from the contractor portal:\n{{link}}",
    variables: [
      { key: "contactName", label: "Contractor name" },
      { key: "note", label: "Organizer note" },
      { key: "exhibitionName", label: "Event name" },
      { key: "link", label: "Upload link" },
    ],
  },
  {
    key: "power-deadline",
    label: "Electrical Power Requirement deadline",
    description: "Reminder for contractors who have not submitted the Electrical Power Requirement form.",
    audience: "vendor",
    actionLabel: "Upload filled PDF now",
    subject: "Reminder: Electrical Power Requirement form deadline tomorrow at 10:00 AM",
    title: "Electrical Power Requirement form deadline",
    body: "Dear Contractors,\n\nThis is a reminder that you have not submitted your Electrical Power Requirement form.\n\nTomorrow, 23 December 2026 at 10:00 AM, is the deadline to submit. After that, if the form is submitted, we are not able to provide you with an electric connection.\n\nPlease download the Electrical Power Supply Order Form, fill it in for your stand, upload the completed PDF, and press Send before the deadline.\n\nStand number: {{standNumber}}\n\nIf you have more than one stand, upload one filled form for each stand and put the stand number in the file name.\n\nThank you.\n\nExhibition Administration Team\niktva 2027",
    variables: [
      { key: "standNumber", label: "Stand number(s)" },
      { key: "link", label: "Upload link" },
    ],
  },
  {
    key: "render-deadline",
    label: "3D render design deadline",
    description: "Reminder for contractors who have not submitted the 3D render design.",
    audience: "vendor",
    actionLabel: "Upload 3D render design",
    subject: "Reminder: 3D render design deadline tomorrow at 10:00 AM",
    title: "3D render design deadline",
    body: "Dear Contractors,\n\nThis is a reminder that you have not submitted your 3D render design.\n\nTomorrow, 23 December 2026 at 10:00 AM, is the deadline to submit.\n\nPlease sign in to the contractor portal and upload the 3D render design for your stand before the deadline.\n\nStand number: {{standNumber}}\n\nThank you.\n\nExhibition Administration Team\niktva 2027",
    variables: [
      { key: "standNumber", label: "Stand number(s)" },
      { key: "link", label: "Portal link" },
    ],
  },
  {
    key: "power-render-deadline",
    label: "Power form and 3D render deadline",
    description: "Reminder for contractors who have not submitted the Electrical Power Requirement form or the 3D render design.",
    audience: "vendor",
    actionLabel: "Open contractor portal",
    subject: "Reminder: Electrical Power Requirement form and 3D render design deadline tomorrow at 10:00 AM",
    title: "Electrical Power Requirement form and 3D render design deadline",
    body: "Dear Contractors,\n\nThis is a reminder that you have not submitted your Electrical Power Requirement form and your 3D render design.\n\nTomorrow, 23 December 2026 at 10:00 AM, is the deadline to submit. After that, if the Electrical Power Requirement form is submitted, we are not able to provide you with an electric connection.\n\nPlease download the Electrical Power Supply Order Form, fill it in for your stand, upload the completed PDF, and press Send. Also upload the 3D render design for your stand before the deadline.\n\nStand number: {{standNumber}}\n\nIf you have more than one stand, upload one filled power form for each stand and put the stand number in the file name.\n\nThank you.\n\nExhibition Administration Team\niktva 2027",
    variables: [
      { key: "standNumber", label: "Stand number(s)" },
      { key: "link", label: "Portal link" },
    ],
  },
  {
    key: "invitations-queued",
    label: "Bulk invitations queued (admin)",
    description: "Sent to the organizer after a bulk invitation starts.",
    audience: "admin",
    actionLabel: "Open the admin portal",
    subject: "{{assigned}} exhibition invitations were queued",
    title: "Invitations queued",
    body: "{{bodyText}}",
    variables: [
      { key: "assigned", label: "Number queued" },
      { key: "bodyText", label: "Default body text" },
    ],
  },
];

const byKey = new Map(EMAIL_TEMPLATES.map((item) => [item.key, item]));

const adminKeyByTemplate: Record<string, EmailTemplateKey> = {
  invitation: "invitation-admin",
  correction: "correction-admin",
  approved: "approved-admin",
  rejected: "rejected-admin",
  "submission-ack": "submission-admin",
  "packet-submitted-admin": "packet-submitted-admin",
  "material-specification-submitted-admin": "material-specification-submitted-admin",
  "national-address-pdf-received-admin": "national-address-pdf-received-admin",
  "invitations-queued": "invitations-queued",
};

export function emailTemplateDefinition(key: string) {
  return byKey.get(key as EmailTemplateKey) ?? null;
}

export function catalogKeyFor(template: string, audience: EmailTemplateAudience = "vendor"): EmailTemplateKey | null {
  if (audience === "admin") {
    const mapped = adminKeyByTemplate[template];
    if (mapped) return mapped;
  }
  if (byKey.has(template as EmailTemplateKey)) return template as EmailTemplateKey;
  return null;
}

function withBrandCasing(vars: Record<string, string | number | undefined | null>) {
  const next: Record<string, string | number | undefined | null> = {};
  for (const [key, value] of Object.entries(vars)) {
    next[key] = typeof value === "string" ? formatBrandName(value) || value : value;
  }
  return next;
}

export function fillTemplate(template: string, vars: Record<string, string | number | undefined | null>) {
  const branded = withBrandCasing(vars);
  const filled = template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const value = branded[key];
    return value === undefined || value === null ? "" : String(value);
  });
  return formatBrandName(filled) || filled;
}

export function composeEmailTemplate(
  key: EmailTemplateKey,
  vars: Record<string, string | number | undefined | null> = {},
  overrides?: EmailTemplateOverrides | null,
): EmailTemplateCopy & { key: EmailTemplateKey; audience: EmailTemplateAudience } {
  const definition = byKey.get(key);
  if (!definition) throw new Error(`Unknown email template: ${key}`);
  const custom = overrides?.[key] ?? {};
  return {
    key,
    audience: definition.audience,
    subject: fillTemplate(custom.subject?.trim() || definition.subject, vars),
    title: fillTemplate(custom.title?.trim() || definition.title, vars),
    body: fillTemplate(custom.body?.trim() || definition.body, vars),
    actionLabel: fillTemplate(custom.actionLabel?.trim() || definition.actionLabel, vars),
  };
}

export function listEmailTemplates(overrides?: EmailTemplateOverrides | null) {
  return EMAIL_TEMPLATES.map((item) => {
    const custom = overrides?.[item.key] ?? {};
    return {
      ...item,
      subject: custom.subject?.trim() || item.subject,
      title: custom.title?.trim() || item.title,
      body: custom.body?.trim() || item.body,
      actionLabel: custom.actionLabel?.trim() || item.actionLabel,
      customized: Boolean(custom.subject || custom.title || custom.body || custom.actionLabel),
    };
  });
}
