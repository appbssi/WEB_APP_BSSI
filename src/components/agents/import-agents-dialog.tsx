
'use client';

import { useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useToast } from '@/hooks/use-toast';
import type { Agent } from '@/lib/types';
import { useFirestore, errorEmitter } from '@/firebase';
import { FirestorePermissionError } from '@/firebase/errors';
import { collection, doc, getDocs } from 'firebase/firestore';
import { writeBatch } from '@/lib/firestore-fast';
import { Loader2 } from 'lucide-react';
import * as z from 'zod';
import { logActivity } from '@/lib/activity-logger';
import { reserveAgentIdcs } from '@/lib/agent-idc';

type AgentImportData = Omit<Agent, 'id' | 'leaveStartDate' | 'leaveEndDate'>;


const contactSchema = z.string()
  .transform(val => val.replace(/\D/g, ''))
  .pipe(z.string().min(8, "Le contact doit contenir au moins 8 chiffres.").max(14, "Le contact ne peut pas dépasser 14 chiffres."))
  .optional()
  .or(z.literal(''));


interface ImportAgentsDialogProps {
  /** Bouton déclencheur (facultatif si la fenêtre est pilotée par open / onOpenChange). */
  children?: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function ImportAgentsDialog({ children, open, onOpenChange }: ImportAgentsDialogProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;
  const setIsOpen = (value: boolean) => {
    if (open === undefined) setInternalOpen(value);
    onOpenChange?.(value);
  };
  const [isImporting, setIsImporting] = useState(false);
  const [agentsToImport, setAgentsToImport] = useState<AgentImportData[]>([]);
  const { toast } = useToast();
  const firestore = useFirestore();

  const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file || !firestore) return;

    setAgentsToImport([]);

    const XLSX = await import('xlsx');
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target?.result as ArrayBuffer);
        const workbook = XLSX.read(data, { type: 'array' });
        const sheetName = workbook.SheetNames[0];
        const worksheet = workbook.Sheets[sheetName];
        
        const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1 }) as any[][];
        if (rows.length === 0) {
            toast({
                variant: 'destructive',
                title: 'Fichier vide',
                description: "Le fichier sélectionné ne contient aucune donnée.",
            });
            return;
        }

        const headerRow = rows[0].map(h => String(h || '').trim().toLowerCase());
        
        // Find indices of columns
        const findColIndex = (names: string[]) => {
          // « Nom complet (fullName) » est accepté comme « Nom complet »
          return headerRow.findIndex(h => names.includes(h) || names.includes(h.replace(/\s*\(.*\)$/, '')));
        };

        const fullNameIdx = findColIndex(['nom complet', 'fullname', 'nom', 'name', 'nom et prénom(s)', 'nom et prenoms']);
        const registrationNumberIdx = findColIndex(['matricule', 'registrationnumber', 'registration_number', 'matricule/reg']);
        const rankIdx = findColIndex(['grade', 'rank', 'grade/rang']);
        const contactIdx = findColIndex(['contact', 'téléphone', 'telephone', 'phone']);
        const addressIdx = findColIndex(['adresse', 'address', 'localisation']);
        const sectionIdx = findColIndex(['section', 'détachement', 'detachement', 'groupement']);

        const getVal = (row: any[], index: number, defaultValue = '') => {
          if (index !== -1 && index < row.length) {
            return String(row[index] || '').trim();
          }
          return defaultValue;
        };

        let invalidContacts = 0;
        const validAgents: AgentImportData[] = [];

        // Loop starting from row 1 (skipping headers)
        for (let i = 1; i < rows.length; i++) {
          const row = rows[i];
          if (!row || row.length === 0) continue;

          let fullName = '';
          let registrationNumber = '';
          let rank = '';
          let rawContact = '';
          let address = '';
          let rawSection = 'Non assigné';

          // Match header name if index found, else use position fallback
          if (fullNameIdx !== -1) {
            fullName = getVal(row, fullNameIdx);
          } else {
            fullName = getVal(row, 0);
          }

          if (registrationNumberIdx !== -1) {
            registrationNumber = getVal(row, registrationNumberIdx);
          } else {
            registrationNumber = getVal(row, 1);
          }

          if (rankIdx !== -1) {
            rank = getVal(row, rankIdx);
          } else {
            rank = getVal(row, 2);
          }

          if (contactIdx !== -1) {
            rawContact = getVal(row, contactIdx);
          } else {
            rawContact = getVal(row, 3);
          }

          if (addressIdx !== -1) {
            address = getVal(row, addressIdx);
          } else if (sectionIdx === -1) {
            address = getVal(row, 4);
          }

          if (sectionIdx !== -1) {
            rawSection = getVal(row, sectionIdx, 'Non assigné');
          } else if (addressIdx === -1) {
            rawSection = getVal(row, 5, 'Non assigné');
          }

          if (!fullName && !registrationNumber) {
            continue; // Skip empty rows
          }

          const contactValidation = contactSchema.safeParse(rawContact);
          // Allow empty contacts, but sanitize if present
          const sanitizedContact = rawContact ? (contactValidation.success ? contactValidation.data : '') : '';

          const agent: AgentImportData = {
              fullName,
              registrationNumber,
              rank,
              contact: sanitizedContact,
              address,
              section: rawSection as Agent['section'],
          };

          if (rawContact && !contactValidation.success) {
            invalidContacts++;
            continue;
          }

          if (!agent.fullName) {
              continue;
          }

          validAgents.push(agent);
        }

        if (invalidContacts > 0) {
            toast({
                title: 'Données ignorées',
                description: `${invalidContacts} agent(s) avec un format de contact invalide ont été ignoré(s).`,
            });
        }
        
        if (validAgents.length === 0) {
            if (invalidContacts === 0 && rows.length > 1) {
                 toast({
                    variant: 'destructive',
                    title: 'Fichier invalide ou vide',
                    description: "Aucun agent valide trouvé. Assurez-vous que les colonnes sont correctes: Nom complet, Matricule, Grade, Contact, Adresse, Section.",
                });
            } else if (rows.length <= 1) {
                 toast({
                    variant: 'destructive',
                    title: 'Fichier vide',
                    description: "Le fichier sélectionné ne contient aucune donnée.",
                });
            }
            return;
        }

        setAgentsToImport(validAgents);
      } catch (error) {
        console.error(error);
        toast({
            variant: 'destructive',
            title: 'Erreur de lecture',
            description: "Impossible de lire le fichier Excel. Assurez-vous qu'il est au bon format.",
        });
      }
    };
    reader.readAsArrayBuffer(file);
  };

  const handleImport = async () => {
    if (!firestore || agentsToImport.length === 0) return;
    
    setIsImporting(true);
    try {
        const batch = writeBatch(firestore);
        const agentsRef = collection(firestore, 'agents');

        // Fiches existantes, retrouvées par matricule puis par nom complet
        const querySnapshot = await getDocs(agentsRef);
        const existingByReg = new Map<string, string>(); // registrationNumber -> docId
        const existingByName = new Map<string, string>(); // fullName (lowercase) -> docId
        const takenIdcs = new Set<string>(); // IDC et matricules déjà utilisés

        querySnapshot.forEach(docSnap => {
            const agent = docSnap.data() as Agent;
            const docId = docSnap.id;
            takenIdcs.add(docId.substring(0, 6).toUpperCase());

            if (agent.registrationNumber) {
                const reg = String(agent.registrationNumber).trim();
                if (reg) existingByReg.set(reg, docId);
                takenIdcs.add(reg.toUpperCase());
            }
            if (agent.fullName) {
                existingByName.set(agent.fullName.trim().toLowerCase(), docId);
            }
        });

        const newAgents: AgentImportData[] = [];
        const newByReg = new Map<string, AgentImportData>();
        const newByName = new Map<string, AgentImportData>();
        const updatedIds = new Set<string>();

        for (const agentData of agentsToImport) {
            const nameKey = agentData.fullName.trim().toLowerCase();
            const regKey = agentData.registrationNumber?.trim() || '';
            const { registrationNumber, ...updatableData } = agentData;

            const docId = existingByReg.get(regKey) || existingByName.get(nameKey);
            if (docId) {
                batch.update(doc(firestore, 'agents', docId), updatableData);
                updatedIds.add(docId);
                continue;
            }

            // Agent présent deux fois dans le fichier : une seule fiche, la dernière ligne l'emporte
            const sameAgent = newByReg.get(regKey) || newByName.get(nameKey);
            if (sameAgent) {
                Object.assign(sameAgent, updatableData);
                continue;
            }

            const newAgent = { ...agentData };
            newAgents.push(newAgent);
            newByName.set(nameKey, newAgent);
            if (regKey) {
                newByReg.set(regKey, newAgent);
                takenIdcs.add(regKey.toUpperCase());
            }
        }

        const idcs = await reserveAgentIdcs(firestore, newAgents.length, takenIdcs);
        newAgents.forEach((agent, i) => {
            batch.set(doc(agentsRef, idcs[i]), { ...agent, leaveStartDate: null, leaveEndDate: null });
        });

        await batch.commit();

        const idcRange = idcs.length > 1 ? ` IDC attribués : ${idcs[0]} à ${idcs[idcs.length - 1]}.`
            : idcs.length === 1 ? ` IDC attribué : ${idcs[0]}.` : '';
        const summary = `${newAgents.length} agent(s) ajouté(s) et ${updatedIds.size} agent(s) mis à jour.${idcRange}`;
        toast({ title: 'Importation terminée !', description: summary });
        logActivity(firestore, `Importation : ${summary}`, 'Agent', '/agents');
        setAgentsToImport([]);
        setIsOpen(false);
    } catch (error) {
        if ((error as { code?: string })?.code === 'permission-denied') {
            errorEmitter.emit('permission-error', new FirestorePermissionError({
                path: 'agents/[batch]',
                operation: 'write',
                requestResourceData: {info: "Batch import/update operation"},
            }));
        } else {
            console.error(error);
            toast({
                variant: 'destructive',
                title: 'Importation impossible',
                description: "Aucun agent n'a été importé. Vérifiez votre connexion et réessayez.",
            });
        }
    } finally {
        setIsImporting(false);
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => {
        setIsOpen(open);
        if(!open) {
            setAgentsToImport([]);
        }
    }}>
      {children && <DialogTrigger asChild>{children}</DialogTrigger>}
      <DialogContent className="w-[calc(100vw-2rem)] sm:max-w-4xl lg:max-w-5xl max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle>Importer et Mettre à jour des Agents</DialogTitle>
          <DialogDescription>
            Sélectionnez un fichier .xlsx. L'IDC de chaque nouvel agent est attribué automatiquement par le système. Un agent déjà enregistré, reconnu par son matricule ou son nom complet, est mis à jour et garde son IDC.
            <br />
            <span className="font-semibold text-foreground">Colonnes à renseigner :</span> Nom complet (fullName), Matricule (registrationNumber), Grade (rank), Contact (contact), Adresse (address), Section (section/Détachement).
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-4 py-4">
            <Input type="file" accept=".xlsx, .xls, .csv" onChange={handleFileChange} />

            {agentsToImport.length > 0 && (
                <div className="max-h-[45vh] overflow-auto rounded-lg border">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Nom et Prénom(s)</TableHead>
                                <TableHead>Matricule</TableHead>
                                <TableHead>Grade</TableHead>
                                <TableHead>Contact</TableHead>
                                <TableHead>Adresse</TableHead>
                                <TableHead>Section (Détachement)</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {agentsToImport.map((agent, index) => (
                                <TableRow key={index}>
                                    <TableCell className="font-medium">{agent.fullName}</TableCell>
                                    <TableCell>{agent.registrationNumber || <span className="text-xs text-muted-foreground italic">N/A</span>}</TableCell>
                                    <TableCell>{agent.rank}</TableCell>
                                    <TableCell>{agent.contact || <span className="text-xs text-muted-foreground italic">N/A</span>}</TableCell>
                                    <TableCell>{agent.address || <span className="text-xs text-muted-foreground italic">N/A</span>}</TableCell>
                                    <TableCell>{agent.section}</TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => { setIsOpen(false); setAgentsToImport([]); }}>Annuler</Button>
          <Button onClick={handleImport} disabled={agentsToImport.length === 0 || isImporting}>
            {isImporting ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {isImporting ? 'Traitement...' : `Importer et Mettre à jour (${agentsToImport.length})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
