# PAYLINK

## Requirements Document

**Problem Summary • Stakeholders • User Stories • Non-Functional Requirements**

---

## 1. Problem Summary

PayLink is an Egypt-based bill-payment service that helps customers pay their utility bills without having to visit utility offices or wait in queues. Customers can use the service through the PayLink mobile application or by visiting agents at small shops. Payments can be made from digital wallets for electricity, water, mobile top-up, and internet services.

The service addresses the need for a convenient and reliable way to make everyday bill payments. It also helps biller companies receive payments quickly and correctly. Since PayLink handles customers’ money and works with different billers, payment accuracy is essential. Failed, delayed, or duplicated payments can lead to financial loss and damage customer trust. PayLink’s purpose is to make bill payments easier for customers while providing billers with a dependable payment channel.

## 2. Stakeholders

| Stakeholder | Role and Interest |
|---|---|
| Customers | Use PayLink to manage their wallets and pay electricity, water, mobile top-up, and internet bills through the mobile application or an agent. They need convenient payments, clear bill amounts and fees, accurate wallet balances, and confirmation of payment results. |
| Agents | Help customers make payments at small shops using PayLink terminals. They need reliable payment processing and their commission to be credited when a payment is completed. |
| Biller companies | Issue bills and receive payments made through PayLink. They need to receive the correct payments and exchange reliable payment confirmation or settlement information with PayLink. |
| PayLink administrators | Manage the billers and services available through PayLink, and maintain fee and payment-limit settings. They need to keep service information and business settings up to date and view daily payment, fee, commission, and failure totals. |
| Support employees | Investigate payment issues by searching for transactions and viewing their history. They can also block or unblock customer accounts and approve customer refund requests for completed payments. They need accurate transaction information to handle these cases. |
| PayLink management | Set the business direction and oversee PayLink's performance. Management needs confidence that customer funds, service-fee income, and agent commissions are handled correctly, and that the service can support busy periods and new billers. |
| Engineering team | Build, test, and maintain the PayLink backend and its biller integrations. The team needs clear requirements and a system that can handle payment failures and delays while allowing new billers to be added without disrupting existing integrations. |
| SMS service provider | Delivers SMS messages that inform customers about payment results. The provider is involved in notification delivery, and service interruptions can affect whether a message reaches a customer. |
| Regulators | Have an interest in PayLink's handling of customers' money because incorrect charges or payments not received by billers may expose the company to regulatory scrutiny. They expect financial transactions to be handled accurately and records to support review of payment activity. |

## 3. User Stories

### Customer Registration and Wallet Management

#### US-01 — Register for PayLink with basic verification

**Related requirement:** FR-1 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to register for PayLink with basic verification, so that I can start using PayLink.

- **Given:** I am not registered with PayLink.
- **When:** I complete the registration process.
- **Then:** PayLink creates my customer account with Basic verification.

#### US-02 — Have my account upgraded to Verified

**Related requirement:** FR-2 · **Actor:** Customer · **Priority:** Should

As a Customer, I want to have my account upgraded to Verified, so that I can use the higher daily payment limit.

- **Given:** my account has Basic verification.
- **When:** my account is upgraded to Verified.
- **Then:** my verification level changes to Verified and my daily payment limit becomes 30,000 EGP.

#### US-03 — View my available wallet balance

**Related requirement:** FR-3 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to view my available wallet balance, so that I can track the money available to spend.

- **Given:** I have a PayLink wallet.
- **When:** I view my wallet balance.
- **Then:** PayLink displays my available balance.

#### US-04 — View my held wallet balance

**Related requirement:** FR-3 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to view my held wallet balance, so that I can see how much money is reserved for pending payments.

- **Given:** my wallet has held funds.
- **When:** I view my wallet balance.
- **Then:** PayLink displays my held balance separately from my available balance.

#### US-05 — View my wallet transaction history

**Related requirement:** FR-3 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to view my wallet transaction history, so that I can track my wallet activity.

- **Given:** my wallet has recorded transactions.
- **When:** I open my transaction history.
- **Then:** PayLink displays my wallet transactions.

#### US-06 — Top up my wallet using a simulated card payment

**Related requirement:** FR-4 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to top up my wallet using a simulated card payment, so that I can add money to my wallet.

- **Given:** I choose the simulated card top-up option and the simulated card payment succeeds.
- **When:** the top-up is completed.
- **Then:** PayLink increases my wallet balance by the top-up amount.

#### US-07 — Complete a cash top-up after receiving cash from a customer

**Related requirement:** FR-4 · **Actor:** Agent · **Priority:** Must

As an Agent, I want to complete a cash top-up after receiving cash from a customer, so that the customer can add money to the wallet using cash.

- **Given:** a customer gives me cash for a wallet top-up.
- **When:** I complete the cash top-up through PayLink.
- **Then:** the customer’s wallet balance increases by the cash amount.

#### US-08 — Create a ledger entry for every wallet balance movement

**Related requirement:** FR-5 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to create a ledger entry for every wallet balance movement, so that every money movement can be traced.

- **Given:** a wallet balance movement takes place.
- **When:** PayLink records the movement.
- **Then:** PayLink creates a corresponding ledger entry.

#### US-09 — Calculate wallet balances from ledger entries

**Related requirement:** FR-5 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to calculate wallet balances from ledger entries, so that wallet balances remain based on recorded money movements.

- **Given:** the wallet has ledger entries.
- **When:** PayLink calculates the wallet balances.
- **Then:** the available and held balances are derived from those entries.

### Biller Catalog and Bill Inquiry

#### US-10 — Add a biller to PayLink

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to add a biller to PayLink, so that the available biller catalog stays up to date.

- **Given:** I have permission to manage the biller catalog.
- **When:** I add a biller with its required information.
- **Then:** PayLink saves the new biller.

#### US-11 — Edit an existing biller

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to edit an existing biller, so that the biller information stays accurate.

- **Given:** the biller exists and I have permission to manage it.
- **When:** I update its information.
- **Then:** PayLink saves the updated biller information.

#### US-12 — Disable an existing biller

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to disable an existing biller, so that customers cannot select a disabled biller.

- **Given:** the biller is active.
- **When:** I disable the biller.
- **Then:** PayLink records the biller as disabled.

#### US-13 — Add a service to a biller

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to add a service to a biller, so that the biller can offer the required service through PayLink.

- **Given:** the biller exists and I have permission to manage its services.
- **When:** I add a service with its required information.
- **Then:** PayLink saves the new service under that biller.

#### US-14 — Edit an existing service

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to edit an existing service, so that the service information stays accurate.

- **Given:** the service exists and I have permission to manage it.
- **When:** I update the service information.
- **Then:** PayLink saves the updated service information.

#### US-15 — Disable an existing service

**Related requirement:** FR-6 · **Actor:** PayLink Administrator · **Priority:** Must

As a PayLink Administrator, I want to disable an existing service, so that customers cannot select a disabled service.

- **Given:** the service is active.
- **When:** I disable the service.
- **Then:** PayLink records the service as disabled.

#### US-16 — View the available billers and services

**Related requirement:** FR-7 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to view the available billers and services, so that I can choose a biller and service.

- **Given:** active billers and services are available.
- **When:** I open the biller catalog.
- **Then:** PayLink displays the available billers and their services.

#### US-17 — View the required input fields for a service

**Related requirement:** FR-7 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to view the required input fields for a service, so that I can provide the correct details for my bill.

- **Given:** I select a supported service.
- **When:** I view the service requirements.
- **Then:** PayLink displays the input fields required for that service.

#### US-18 — Request a bill inquiry before paying

**Related requirement:** FR-8 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to request a bill inquiry before paying, so that I know the full cost before I pay.

- **Given:** I enter the required details for a supported service.
- **When:** I request a bill inquiry.
- **Then:** PayLink displays the bill amount, applicable service fee, and total amount before payment.

### Payment Processing and Biller Integration

#### US-19 — Submit a bill payment from my PayLink wallet

**Related requirement:** FR-9 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to submit a bill payment from my PayLink wallet, so that I can complete the payment using my available funds.

- **Given:** my wallet has sufficient available funds and the payment passes the required checks.
- **When:** I confirm the bill payment.
- **Then:** PayLink starts processing the payment from my wallet.

#### US-20 — Resubmit a payment request using the same idempotency key

**Related requirement:** FR-10 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to resubmit a payment request using the same idempotency key, so that I am not charged twice for the same request.

- **Given:** a payment request has already been processed with an idempotency key.
- **When:** I submit the same request again with that key.
- **Then:** PayLink returns the original result and does not create a second charge.

#### US-21 — Move an Initiated payment to FundsHeld when checks pass

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to move an Initiated payment to FundsHeld when checks pass, so that the payment follows the required lifecycle.

- **Given:** a payment is Initiated, fraud checks pass, and the wallet has sufficient funds.
- **When:** PayLink completes the required checks.
- **Then:** the payment moves to FundsHeld.

#### US-22 — Reject an Initiated payment when required checks fail

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to reject an Initiated payment when required checks fail, so that a payment that fails the required checks cannot proceed.

- **Given:** a payment is Initiated and a required fraud check fails or funds are insufficient.
- **When:** PayLink evaluates the payment.
- **Then:** the payment moves to Rejected and no amount is charged to the wallet.

#### US-23 — Move a FundsHeld payment to SentToBiller

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to move a FundsHeld payment to SentToBiller, so that the payment status reflects that the request was sent.

- **Given:** a payment is in FundsHeld status.
- **When:** PayLink sends the payment request to the biller.
- **Then:** the payment moves to SentToBiller.

#### US-24 — Complete a payment after the biller confirms it

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to complete a payment after the biller confirms it, so that the payment result reflects the biller confirmation.

- **Given:** a payment is in SentToBiller status.
- **When:** the biller confirms that the payment succeeded.
- **Then:** the payment moves to Completed.

#### US-25 — Mark a payment as Failed when the biller refuses it

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to mark a payment as Failed when the biller refuses it, so that the payment result reflects the biller refusal.

- **Given:** a payment is in SentToBiller status.
- **When:** the biller refuses the payment.
- **Then:** the payment moves to Failed.

#### US-26 — Mark a payment as Unknown when the biller does not respond in time

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to mark a payment as Unknown when the biller does not respond in time, so that a delayed result is not treated as an immediate failure.

- **Given:** a payment is in SentToBiller status.
- **When:** the biller does not respond before the 10-second timeout.
- **Then:** the payment moves to Unknown and its held funds remain reserved.

#### US-27 — Complete an Unknown payment after a later biller confirmation

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to complete an Unknown payment after a later biller confirmation, so that a delayed successful payment can be completed correctly.

- **Given:** a payment is in Unknown status.
- **When:** PayLink receives a later confirmation that the biller received the payment.
- **Then:** the payment moves to Completed.

#### US-28 — Mark an Unknown payment as Failed after a confirmed refusal

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to mark an Unknown payment as Failed after a confirmed refusal, so that a payment confirmed as unsuccessful can be handled safely.

- **Given:** a payment is in Unknown status.
- **When:** the biller later refuses the payment or reconciliation confirms that it was not received.
- **Then:** the payment moves to Failed.

#### US-29 — Prevent further transitions from final payment statuses

**Related requirement:** FR-11 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to prevent further transitions from final payment statuses, so that final payment results cannot be changed.

- **Given:** a payment is Completed, Rejected, or Refunded.
- **When:** another status transition is attempted.
- **Then:** PayLink keeps the existing final status unchanged.

#### US-30 — Hold the total payment amount before contacting the biller

**Related requirement:** FR-12 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to hold the total payment amount before contacting the biller, so that my money is reserved before the biller is contacted.

- **Given:** a payment passes the required checks and the wallet has enough available funds.
- **When:** PayLink prepares to send the payment to the biller.
- **Then:** PayLink holds the total amount, including the service fee, before sending the request.

#### US-31 — Release held funds when a payment fails

**Related requirement:** FR-12 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to release held funds when a payment fails, so that my money is returned when the biller does not receive the payment.

- **Given:** a payment has held funds and is marked Failed.
- **When:** PayLink releases the hold.
- **Then:** the held amount returns to the customer’s available wallet balance.

#### US-32 — Receive an update when a timed-out payment is still being processed

**Related requirement:** FR-13 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive an update when a timed-out payment is still being processed, so that I know that the payment is still being checked.

- **Given:** a live biller has not responded within 10 seconds and the payment becomes Unknown.
- **When:** PayLink records the Unknown status.
- **Then:** PayLink informs me that the payment is still being processed.

#### US-33 — Retry the status inquiry for an Unknown payment

**Related requirement:** FR-13 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to retry the status inquiry for an Unknown payment, so that PayLink can determine the result before reconciliation.

- **Given:** a payment is in Unknown status.
- **When:** the retry schedule is reached.
- **Then:** PayLink re-queries the payment up to three times after 1, 5, and 15 minutes, then waits for reconciliation.

#### US-34 — Send a valid asynchronous payment callback

**Related requirement:** FR-14 · **Actor:** Biller Company (TopUpNet) · **Priority:** Must

As a Biller Company (TopUpNet), I want to send a valid asynchronous payment callback, so that the final payment result is applied to the correct payment.

- **Given:** TopUpNet has a final result for a payment.
- **When:** TopUpNet sends a valid callback to PayLink.
- **Then:** PayLink applies the callback result to the matching payment.

#### US-35 — Ignore a duplicate TopUpNet callback

**Related requirement:** FR-14 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to ignore a duplicate TopUpNet callback, so that the same callback cannot complete or update a payment twice.

- **Given:** PayLink has already processed a callback.
- **When:** the same callback is received again.
- **Then:** PayLink ignores the duplicate and does not update or complete the payment a second time.

#### US-36 — Use ElectroCo to process my electricity bill payment

**Related requirement:** FR-15 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to use ElectroCo to process my electricity bill payment, so that I can pay my electricity bill through PayLink.

- **Given:** I submit an electricity payment for ElectroCo.
- **When:** PayLink communicates with ElectroCo.
- **Then:** PayLink uses ElectroCo’s REST/JSON format and handles its immediate confirmation.

#### US-37 — Use AquaCo to process my water bill payment

**Related requirement:** FR-15 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to use AquaCo to process my water bill payment, so that I can pay my water bill through PayLink.

- **Given:** I submit a water payment for AquaCo.
- **When:** PayLink communicates with AquaCo.
- **Then:** PayLink uses AquaCo’s SOAP-style XML over HTTP format and handles its responses.

#### US-38 — Use TopUpNet to process a mobile top-up

**Related requirement:** FR-15 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to use TopUpNet to process a mobile top-up, so that I can top up a mobile through PayLink.

- **Given:** I submit a mobile top-up for TopUpNet.
- **When:** TopUpNet first returns an “accepted” response and later sends a final callback.
- **Then:** PayLink treats “accepted” as an acknowledgement only and applies the final success or failed result from the callback.

### Fees, Commissions, and Payment Controls

#### US-39 — See the correct fixed fee for an electricity or water bill

**Related requirement:** FR-16 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to see the correct fixed fee for an electricity or water bill, so that I know the fee that will be added to my electricity or water bill.

- **Given:** I request an electricity or water bill inquiry.
- **When:** PayLink calculates the service fee.
- **Then:** the service fee is 2.50 EGP.

#### US-40 — See the correct percentage fee for a mobile top-up

**Related requirement:** FR-16 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to see the correct percentage fee for a mobile top-up, so that I know the final cost of my mobile top-up before paying.

- **Given:** I request a mobile top-up inquiry.
- **When:** PayLink calculates the service fee.
- **Then:** the fee is 1.5% of the top-up amount with a minimum of 1 EGP, rounded to two decimal places using round-half-up.

#### US-41 — Receive a zero service fee when an applicable promotion is active

**Related requirement:** FR-16 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive a zero service fee when an applicable promotion is active, so that I am charged the promotional fee when I qualify.

- **Given:** a promotion is active for the selected biller and the payment date is within the promotion period.
- **When:** PayLink calculates the service fee.
- **Then:** the service fee is 0 EGP.

#### US-42 — Pay a bill on behalf of a customer

**Related requirement:** FR-17 · **Actor:** Agent · **Priority:** Should

As an Agent, I want to pay a bill on behalf of a customer, so that I can provide bill-payment service to the customer.

- **Given:** a customer asks me to pay a bill.
- **When:** I submit the payment through the PayLink terminal on the customer’s behalf.
- **Then:** PayLink processes the payment for that customer.

#### US-43 — Receive 40% of the service fee as commission for a completed agent-assisted payment

**Related requirement:** FR-17 · **Actor:** Agent · **Priority:** Should

As an Agent, I want to receive 40% of the service fee as commission for a completed agent-assisted payment, so that I am paid for the bill-payment service I provide.

- **Given:** an agent-assisted payment is Completed.
- **When:** PayLink credits the agent commission.
- **Then:** the agent receives 40% of the service fee in the agent wallet.

#### US-44 — Receive a clear rejection when a payment exceeds the single-payment limit

**Related requirement:** FR-18 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive a clear rejection when a payment exceeds the single-payment limit, so that I understand why a payment is rejected.

- **Given:** the bill amount is greater than 10,000 EGP.
- **When:** I submit the payment.
- **Then:** PayLink rejects it and explains that the single-payment limit was exceeded.

#### US-45 — Receive a clear rejection when a payment exceeds my daily limit

**Related requirement:** FR-18 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive a clear rejection when a payment exceeds my daily limit, so that I understand which daily limit prevents the payment.

- **Given:** the payment would make my daily bill-amount total exceed my account limit.
- **When:** I submit the payment.
- **Then:** PayLink rejects it and identifies the applicable limit: 5,000 EGP for Basic or 30,000 EGP for Verified accounts. The service fee is excluded from this limit calculation.

#### US-46 — Have my account temporarily blocked after excessive payment activity

**Related requirement:** FR-19 · **Actor:** Customer · **Priority:** Should

As a Customer, I want to have my account temporarily blocked after excessive payment activity, so that unusual payment activity is restricted.

- **Given:** my account has made more than five payments within 60 seconds.
- **When:** I attempt the sixth or a later payment in that period.
- **Then:** PayLink blocks my account for 10 minutes.

### Support, Notifications, Settings, and Audit

#### US-47 — Search for a payment using its reference

**Related requirement:** FR-20 · **Actor:** Support Employee · **Priority:** Must

As a Support Employee, I want to search for a payment using its reference, so that I can investigate a payment.

- **Given:** I have a payment reference.
- **When:** I search for that reference.
- **Then:** PayLink displays the matching payment, or indicates that no matching payment was found.

#### US-48 — View the full history of a payment

**Related requirement:** FR-20 · **Actor:** Support Employee · **Priority:** Must

As a Support Employee, I want to view the full history of a payment, so that I can understand what happened to the payment.

- **Given:** I have opened a matching payment.
- **When:** I request its history.
- **Then:** PayLink displays the full history of that payment.

#### US-49 — Block a customer account

**Related requirement:** FR-21 · **Actor:** Support Employee · **Priority:** Should

As a Support Employee, I want to block a customer account, so that I can restrict a customer account when support action is needed.

- **Given:** the customer account is Active.
- **When:** I block the account.
- **Then:** PayLink changes its status to Blocked.

#### US-50 — Unblock a customer account

**Related requirement:** FR-21 · **Actor:** Support Employee · **Priority:** Should

As a Support Employee, I want to unblock a customer account, so that I can restore access to a customer account.

- **Given:** the customer account is Blocked.
- **When:** I unblock the account.
- **Then:** PayLink changes its status to Active.

#### US-51 — Receive an SMS when a payment is completed

**Related requirement:** FR-22 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive an SMS when a payment is completed, so that I know when my payment is completed.

- **Given:** my payment is Completed.
- **When:** PayLink records the completed result.
- **Then:** PayLink sends me an SMS notification.

#### US-52 — Receive a push notification when a payment is completed

**Related requirement:** FR-22 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive a push notification when a payment is completed, so that I receive an immediate app notification when my payment is completed.

- **Given:** my payment is Completed.
- **When:** PayLink records the completed result.
- **Then:** PayLink sends me a push notification.

#### US-53 — Receive an SMS when a payment fails

**Related requirement:** FR-22 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive an SMS when a payment fails, so that I know when my payment fails.

- **Given:** my payment is Failed.
- **When:** PayLink records the failed result.
- **Then:** PayLink sends me an SMS notification.

#### US-54 — Receive a push notification when a payment fails

**Related requirement:** FR-22 · **Actor:** Customer · **Priority:** Must

As a Customer, I want to receive a push notification when a payment fails, so that I receive an app notification when my payment fails.

- **Given:** my payment is Failed.
- **When:** PayLink records the failed result.
- **Then:** PayLink sends me a push notification.

#### US-55 — Retry delivery of a failed SMS or email notification

**Related requirement:** FR-23 · **Actor:** PayLink System · **Priority:** Should

As PayLink, I want to retry delivery of a failed SMS or email notification, so that a temporary delivery problem does not stop PayLink from trying to inform the customer.

- **Given:** an SMS or email notification delivery attempt fails.
- **When:** PayLink retries the delivery.
- **Then:** PayLink makes up to three retry attempts.

#### US-56 — Mark a notification as undelivered after all retries fail

**Related requirement:** FR-23 · **Actor:** PayLink System · **Priority:** Should

As PayLink, I want to mark a notification as undelivered after all retries fail, so that the system records when a notification could not be delivered.

- **Given:** the initial notification attempt and all three retry attempts have failed.
- **When:** the final retry is unsuccessful.
- **Then:** PayLink marks the notification as Undelivered.

#### US-57 — Update service fee values without redeploying PayLink

**Related requirement:** FR-24 · **Actor:** PayLink Administrator · **Priority:** Should

As a PayLink Administrator, I want to update service fee values without redeploying PayLink, so that fee rules can be changed when business needs change.

- **Given:** I have permission to manage settings.
- **When:** I update and save a service fee value.
- **Then:** PayLink stores the new value without redeployment and uses it in subsequent fee calculations.

#### US-58 — Update payment limit values without redeploying PayLink

**Related requirement:** FR-24 · **Actor:** PayLink Administrator · **Priority:** Should

As a PayLink Administrator, I want to update payment limit values without redeploying PayLink, so that payment limits can be changed when business needs change.

- **Given:** I have permission to manage settings.
- **When:** I update and save a payment limit.
- **Then:** PayLink stores the new value without redeployment and uses it in subsequent limit checks.

#### US-59 — Create an audit record for every money movement

**Related requirement:** FR-25 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to create an audit record for every money movement, so that money movements can be reviewed and traced.

- **Given:** a money movement takes place.
- **When:** PayLink records the movement.
- **Then:** an audit record is created with who performed it, when it happened, and why.

#### US-60 — Create an audit record for every administrative action

**Related requirement:** FR-25 · **Actor:** PayLink System · **Priority:** Must

As PayLink, I want to create an audit record for every administrative action, so that administrative activity can be reviewed and traced.

- **Given:** an administrative action is completed.
- **When:** PayLink records the action.
- **Then:** an audit record is created with who performed it, when it happened, and why.

### Reconciliation and Daily Reporting

#### US-61 — Submit daily settlement data to PayLink

**Related requirement:** FR-26 · **Actor:** Biller Company · **Priority:** Should

As a Biller Company, I want to submit daily settlement data to PayLink, so that PayLink can compare the biller’s data with its own records.

- **Given:** the biller has prepared its daily settlement data.
- **When:** the biller sends the data to PayLink.
- **Then:** PayLink receives the settlement data for reconciliation.

#### US-62 — Compare settlement entries with PayLink payment records

**Related requirement:** FR-26 · **Actor:** PayLink System · **Priority:** Should

As PayLink, I want to compare settlement entries with PayLink payment records, so that differences between the two sets of records can be identified.

- **Given:** PayLink has received settlement data from a biller.
- **When:** daily reconciliation is performed.
- **Then:** PayLink compares the listed payments with its own payment records.

#### US-63 — Generate a daily reconciliation report

**Related requirement:** FR-26 · **Actor:** PayLink System · **Priority:** Should

As PayLink, I want to generate a daily reconciliation report, so that support employees can review the reconciliation results.

- **Given:** the settlement comparison has been performed.
- **When:** PayLink completes the reconciliation.
- **Then:** PayLink produces a reconciliation report.

#### US-64 — Flag differences found during reconciliation

**Related requirement:** FR-26 · **Actor:** PayLink System · **Priority:** Should

As PayLink, I want to flag differences found during reconciliation, so that support employees can identify differences that need attention.

- **Given:** the reconciliation comparison finds a difference.
- **When:** PayLink generates the report.
- **Then:** the difference is flagged for support review.

#### US-65 — View the daily reconciliation report

**Related requirement:** FR-26 · **Actor:** Support Employee · **Priority:** Should

As a Support Employee, I want to view the daily reconciliation report, so that I can investigate differences between PayLink and the biller.

- **Given:** a reconciliation report has been generated.
- **When:** I open the report.
- **Then:** PayLink displays the report and its flagged differences.

### Daily Biller Summary

#### US-66 — View the daily payment count for each biller

**Related requirement:** FR-28 · **Actor:** PayLink Administrator · **Priority:** Could

As a PayLink Administrator, I want to view the daily payment count for each biller, so that I can monitor payment activity by biller.

- **Given:** payment activity exists for the selected day.
- **When:** I view daily payment counts.
- **Then:** PayLink displays the number of payments grouped by biller.

#### US-67 — View the daily service fees earned from each biller

**Related requirement:** FR-28 · **Actor:** PayLink Administrator · **Priority:** Could

As a PayLink Administrator, I want to view the daily service fees earned from each biller, so that I can monitor fee income by biller.

- **Given:** payment activity exists for the selected day.
- **When:** I view daily fee totals.
- **Then:** PayLink displays service fees earned, grouped by biller.

#### US-68 — View the daily commissions paid for each biller

**Related requirement:** FR-28 · **Actor:** PayLink Administrator · **Priority:** Could

As a PayLink Administrator, I want to view the daily commissions paid for each biller, so that I can monitor agent commission payments by biller.

- **Given:** agent-assisted payment activity exists for the selected day.
- **When:** I view daily commission totals.
- **Then:** PayLink displays commissions paid, grouped by biller.

#### US-69 — View the daily payment failures for each biller

**Related requirement:** FR-28 · **Actor:** PayLink Administrator · **Priority:** Could

As a PayLink Administrator, I want to view the daily payment failures for each biller, so that I can monitor payment failures by biller.

- **Given:** payment activity exists for the selected day.
- **When:** I view daily failure totals.
- **Then:** PayLink displays the number of failed payments, grouped by biller.

## 4. Non-Functional Requirements

| NFR ID | Category | Requirement | Measurement / Verification |
|---|---|---|---|
| NFR-01 | Correctness | The system must prevent double charges and negative wallet balances during duplicate-request and concurrent-payment scenarios. | Run duplicate-request tests and concurrency tests involving payments from the same wallet. Verify that no duplicate charge occurs and that no wallet balance becomes negative. |
| NFR-02 | Performance | The system must sustain 100 payments per second for one minute when tested against the mock billers. | Run a performance test against the mock billers for one continuous minute and verify that the system sustains a rate of 100 payments per second throughout the test. |
| NFR-03 | Resilience | An outage of one biller must not prevent the system from processing payments through other billers. | Make one mock biller unavailable while sending payment requests to other mock billers. Verify that payments through the available billers continue to be processed. |
| NFR-04 | Modifiability | Adding a new biller must require changes only to the Biller Integration module and its configuration. | Add a new mock biller and review the changes made. Verify that no other modules need to be modified. |
| NFR-05 | Auditability | Every money movement must have an audit record. The record must identify who performed the action, when it happened, and why. | Review the audit records for money movements and verify that 100% have a corresponding record containing who, when, and why. |
| NFR-06 | Testability | The domain logic must achieve at least 70% line coverage, as measured by the CI pipeline. | Run the CI pipeline and check its line-coverage report for the domain logic. Verify that the reported coverage is at least 70%. |

## 5. AI Questions and Ambiguities

| Question / Ambiguity | Question | Team Decision |
|---|---|---|
| TopUpNet Accepted Response | Does “accepted” mean that the payment succeeded? TopUpNet sends “accepted” first and provides the final “success” or “failed” result later through a callback. The brief also defines a 10-second timeout for live billers. | Treat “accepted” as an acknowledgement only, not as payment success. If no final response arrives within 10 seconds, set the payment to Unknown and keep the funds held. A later valid callback moves the payment to Completed or Failed according to its result. |
| Optional NetCo Integration | The project overview mentions internet bills, but Section 2.4 makes NetCo’s batch integration optional. The required integrations are ElectroCo, AquaCo, and TopUpNet. | Do not implement NetCo. The project will support only the three required billers: ElectroCo, AquaCo, and TopUpNet. Internet bill payments will not be offered in the implemented scope. |
| Payment Limits and Service Fees | Should the single-payment and daily limits be checked against the bill amount alone, or against the total amount after adding the service fee? | Calculate the single-payment and daily limits using the bill amount only. Exclude the service fee from the limit calculation. The service fee is still included in the total amount debited from the wallet. |
| Rounding Percentage Fees | The brief requires exact decimal money values and prohibits floating-point calculations, but it does not specify how to round percentage fees when the result has more than two decimal places. | Use exact decimal arithmetic and round the final EGP fee to two decimal places using the round-half-up rule. |
| Registration | FR states that a customer can register for PayLink. However, it is unclear whether registration is limited to customers or available to all types of users. | We decided that registration is available to all users, not only customers. Each user is assigned a specific role, such as Customer, Agent, Support Employee, or PayLink Administrator. Access to system features and permissions depends on the assigned role. |
