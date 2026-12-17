package com.spendtracker

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private fun billReward(b: CcBill): Double =
    b.actual ?: RewardMath.billReward(b.amount ?: 0.0, b.rate ?: 0.0, b.adhoc)

@Composable
fun BillsScreen(vm: AppViewModel) {
    var editing by remember { mutableStateOf<CcBill?>(null) }
    var addingCard by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf(0) }   // 0 all, 1 paid, 2 pending

    Column(Modifier.fillMaxSize()) {
        MonthBar(vm)
        val s = vm.state
        if (!vm.configured) {
            NotConfigured()
        } else if (s != null) {
            val unsorted = if (s.ccBills.isNotEmpty()) s.ccBills
            else s.templateCards.map { CcBill(-1, it, null, "", null, null) }
            // Ascending by statement (bill) date; cards without a readable bill date go last.
            val all = unsorted.sortedBy { Reminders.billDay(s, it.card) ?: 99 }
            val paid = all.filter { it.isPaid }
            val pending = all.filter { !it.isPaid }
            val shown = when (filter) {
                1 -> paid
                2 -> pending
                else -> pending + paid
            }

            LazyColumn(
                Modifier.fillMaxSize(),
                contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item {
                    AppCard(Modifier.fillMaxWidth()) {
                        Row(
                            Modifier.fillMaxWidth().padding(vertical = 14.dp),
                            horizontalArrangement = Arrangement.SpaceEvenly,
                        ) {
                            Stat("Bills paid", inr(paid.sumOf { it.amount ?: 0.0 }), Brand.Blue)
                            Stat("Rewards", inr(paid.sumOf { billReward(it) }), Brand.Green)
                            Stat("Not paid", pending.size.toString(), Brand.Amber)
                        }
                    }
                }
                item {
                    Button(onClick = { addingCard = true }, modifier = Modifier.fillMaxWidth()) {
                        Icon(Icons.Default.Add, contentDescription = null)
                        Spacer(Modifier.width(8.dp))
                        Text("Add credit card")
                    }
                }
                item {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Pill("All ${all.size}", Brand.Indigo, filled = filter == 0, onClick = { filter = 0 })
                        Pill("Paid ${paid.size}", Brand.Green, filled = filter == 1, onClick = { filter = 1 })
                        Pill("Not paid ${pending.size}", Brand.Amber, filled = filter == 2, onClick = { filter = 2 })
                    }
                }
                item {
                    Text(
                        "Pay each card's bill from the method that earns the most. Rates show in the picker.",
                        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                items(shown) { b ->
                    val due = s.dues.firstOrNull { it.card == b.card }
                    AppCard(Modifier.fillMaxWidth(), onClick = { editing = b }) {
                        Row(Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                            Avatar(b.card, Brand.colorFor(b.card))
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(b.card, fontWeight = FontWeight.Bold)
                                Text(
                                    if (b.isPaid) "Paid via ${b.method}" else "Tap to mark paid",
                                    fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                if (due != null) {
                                    Text(
                                        "Bill ${due.billDate} · due ${due.dueDate}",
                                        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            if (b.isPaid) {
                                Column(horizontalAlignment = Alignment.End) {
                                    Text(inr(b.amount), fontWeight = FontWeight.SemiBold)
                                    Text("+" + inr(billReward(b)), fontSize = 12.sp, color = Brand.Green, fontWeight = FontWeight.SemiBold)
                                }
                            } else {
                                Pill("Not paid", Brand.Amber)
                            }
                        }
                    }
                }
            }
        }
    }

    editing?.let { BillDialog(vm, it) { editing = null } }
    if (addingCard) AddCardDialog(vm) { addingCard = false }
}

@Composable
private fun AddCardDialog(vm: AppViewModel, onDismiss: () -> Unit) {
    val s = vm.state ?: return
    var name by remember { mutableStateOf("") }
    var billDate by remember { mutableStateOf("") }
    var dueDate by remember { mutableStateOf("") }
    var limitText by remember { mutableStateOf("") }
    // One optional field per column of the Card list tab (after the card name), so it follows your sheet.
    val headers = s.cardHeader.drop(1).filter { it.isNotBlank() }
    val values = remember { mutableStateMapOf<String, String>() }

    val trimmed = name.trim()
    val taken = trimmed.isNotEmpty() && (s.dues.any { it.card.equals(trimmed, true) } || s.cards.any { it.firstOrNull()?.trim().equals(trimmed, true) })
    val limit = if (limitText.isBlank()) null else limitText.toDoubleOrNull()
    val valid = trimmed.isNotEmpty() && !taken && (limitText.isBlank() || limit != null)

    AlertDialog(
        onDismissRequest = { if (!vm.busy) onDismiss() },
        title = { Text("Add credit card") },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = name, onValueChange = { name = it }, label = { Text("Card name") },
                    singleLine = true, isError = taken, modifier = Modifier.fillMaxWidth(),
                )
                if (taken) Text("A card with this name already exists.", color = MaterialTheme.colorScheme.error, fontSize = 13.sp)
                Text("Everything below is optional.", fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text("Due dates", fontWeight = FontWeight.SemiBold)
                OutlinedTextField(
                    value = billDate, onValueChange = { billDate = it }, label = { Text("Bill date (e.g. 3rd)") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = dueDate, onValueChange = { dueDate = it }, label = { Text("Due date (e.g. 18th or 2nd next month)") },
                    singleLine = true, modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = limitText, onValueChange = { limitText = it }, label = { Text("Card limit (₹)") },
                    singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text("Card details & rewards", fontWeight = FontWeight.SemiBold)
                headers.forEach { h ->
                    OutlinedTextField(
                        value = values[h] ?: "", onValueChange = { values[h] = it }, label = { Text(h) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Text(
                    "The card is added to your Card list, the due-date list and this month's card bills (as not paid).",
                    fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                vm.lastError?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp) }
            }
        },
        confirmButton = {
            PrimaryButton(if (vm.busy) "Saving…" else "Add card", enabled = valid && !vm.busy) {
                vm.addCard(trimmed, values.filterValues { it.isNotBlank() }, billDate.trim(), dueDate.trim(), limit) { ok -> if (ok) onDismiss() }
            }
        },
        dismissButton = { TextButton(onClick = onDismiss, enabled = !vm.busy) { Text("Cancel") } },
    )
}

@Composable
private fun BillDialog(vm: AppViewModel, item: CcBill, onDismiss: () -> Unit) {
    val s = vm.state ?: return
    var amountText by remember { mutableStateOf(item.amount?.takeIf { it > 0.0 || item.isPaid }?.let { plain(it) } ?: "") }
    var method by remember { mutableStateOf(item.method) }
    var adhocText by remember { mutableStateOf(item.adhoc.takeIf { it != 0.0 }?.let { plain(it) } ?: "") }
    var confirmClear by remember { mutableStateOf(false) }

    val amount = amountText.toDoubleOrNull()
    val rate = RewardMath.rateOf(s.rewards, method)
    val isZero = amount != null && amount == 0.0
    val adhoc = if (adhocText.isBlank()) 0.0 else adhocText.toDoubleOrNull()
    val valid = amount != null && amount >= 0.0 && (isZero || method.isNotBlank()) && adhoc != null
    val methods = s.rewards.sortedByDescending { it.rate }.map { it.name }

    AlertDialog(
        onDismissRequest = { if (!vm.busy) onDismiss() },
        title = { Text(item.card) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                HistoryChart(vm, "bill", item.card)
                OutlinedTextField(
                    value = amountText, onValueChange = { amountText = it }, label = { Text("Bill amount (₹)") },
                    singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    modifier = Modifier.fillMaxWidth(),
                )
                Picker("Paid with", if (isZero) "" else method, methods, { method = it }, enabled = !isZero) { name ->
                    val r = RewardMath.rateOf(s.rewards, name)
                    if (r == null) name else "$name (${pctOfRate(r)})"
                }
                OutlinedTextField(
                    value = adhocText, onValueChange = { adhocText = it }, label = { Text("Extra reward ₹ (optional)") },
                    singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (isZero) {
                    Text(
                        "No bill this month: only the amount (0) is saved and it leaves the pending list.",
                        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (amount != null && rate != null && !isZero) {
                    Text(
                        "Reward: ${inr(RewardMath.billReward(amount, rate, adhoc ?: 0.0, RewardMath.txnLimitOf(s.rewards, method)))} at ${pctOfRate(rate)}",
                        color = Brand.Green, fontWeight = FontWeight.SemiBold,
                    )
                }
                if (!isZero && RewardMath.monthlyLimitOf(s.rewards, method) == null && method in RewardMath.cappedMethods) {
                    Text(
                        "Capped at ${inr(RewardMath.DEBIT_CAP)} per month for this method (applied in the monthly total).",
                        fontSize = 12.sp, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            PrimaryButton(if (vm.busy) "Saving…" else "Save to sheet", enabled = valid && !vm.busy) {
                vm.markBill(item.row, item.card, amount!!, if (isZero) "" else method, adhoc ?: 0.0) { ok -> if (ok) onDismiss() }
            }
        },
        dismissButton = {
            Row {
                if (item.isPaid && item.row > 0) {
                    TextButton(
                        onClick = {
                            if (!confirmClear) confirmClear = true
                            else vm.clearBill(item.row, item.card) { ok -> if (ok) onDismiss() }
                        },
                        enabled = !vm.busy,
                        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
                    ) { Text(if (confirmClear) "Tap again to clear" else "Clear") }
                }
                TextButton(onClick = onDismiss, enabled = !vm.busy) { Text("Cancel") }
            }
        },
    )
}
