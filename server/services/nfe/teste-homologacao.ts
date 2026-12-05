/**
 * Script CLI de Homologação NF-e (Fase 1 — SEFAZ Homologação).
 *
 * Execução:
 *   npm run nfe:teste-homologacao            # Bateria completa: 3 emissões + 1 consulta + 1 CC-e + 1 cancelamento
 *   npm run nfe:teste-homologacao -- --single # Apenas 1 emissão de teste rápida
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  cancelarNFe,
  cartaCorrecao,
  consultarNFe,
  emitirNFe,
  type EmitirNFePayload,
} from './nfe';
import { loadNFeConfig } from './config';

function pickAlternateUf(ufEmitente: string): { uf: string; cidade: string; cep: string } {
  if (ufEmitente.toUpperCase() === 'SP') {
    return { uf: 'RJ', cidade: 'Rio de Janeiro', cep: '20040020' };
  }
  return { uf: 'SP', cidade: 'Sao Paulo', cep: '01001000' };
}

function buildMinimumTestPayload(params: {
  numero: number;
  destinatarioDocumento: string;
  destUf: string;
  destCidade: string;
  destCep: string;
  ncmPadrao: string;
}): EmitirNFePayload {
  return {
    numero: params.numero,
    naturezaOperacao: 'VENDA DE MERCADORIA',
    destinatario: {
      documento: params.destinatarioDocumento,
      nome: 'NF-E EMITIDA EM AMBIENTE DE HOMOLOGACAO - SEM VALOR FISCAL',
      indIEDest: 9,
      endereco: {
        logradouro: 'Avenida Paulista',
        numero: '1000',
        bairro: 'Bela Vista',
        cidade: params.destCidade,
        uf: params.destUf,
        cep: params.destCep,
      },
    },
    itens: [
      {
        codigo: `TESTE-VEST-${params.numero}`,
        descricao: 'VESTIDO FEMININO TESTE HOMOLOGACAO',
        ncm: params.ncmPadrao,
        unidade: 'UN',
        quantidade: 1,
        valorUnitario: 100.0,
      },
    ],
    valorFrete: 0.0,
    pagamento: {
      meio: '17', // PIX
      indicador: 0,
      tipoIntegracao: '2',
    },
  };
}

function saveTestArtifacts(
  outputDir: string,
  chave44: string,
  xml: string,
  danfePdfBase64: string
): { xmlPath: string; pdfPath: string; pdfBytes: number } {
  fs.mkdirSync(outputDir, { recursive: true });
  const xmlPath = path.join(outputDir, `${chave44}.xml`);
  const pdfPath = path.join(outputDir, `${chave44}-danfe.pdf`);

  fs.writeFileSync(xmlPath, xml, 'utf8');
  const pdfBuffer = Buffer.from(danfePdfBase64, 'base64');
  if (pdfBuffer.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new Error(`Arquivo DANFE gerado para ${chave44} não possui cabeçalho PDF válido.`);
  }
  fs.writeFileSync(pdfPath, pdfBuffer);

  return { xmlPath, pdfPath, pdfBytes: pdfBuffer.length };
}

async function main(): Promise<void> {
  const isSingleMode = process.argv.includes('--single');

  console.log('===================================================================');
  console.log('  SAGAS.MODA — Teste de Emissão NF-e em SEFAZ Homologação (Fase 1)');
  console.log('===================================================================');

  // Valida configuração + trava obrigatória NFE_ENV=homologation
  const config = loadNFeConfig();
  const baseNumero = Number(String(Date.now()).slice(-6));
  const altDest = pickAlternateUf(config.emitente.endereco.uf);

  // Em homologação, utilizar o próprio CNPJ do emitente como destinatário é aceito pela SEFAZ sem CPF real de terceiros
  const destDoc = config.emitente.cnpj;

  console.log(`Ambiente     : HOMOLOGAÇÃO (tpAmb=2)`);
  console.log(`Emitente UF  : ${config.emitente.endereco.uf} (cUF=${config.cUF})`);
  console.log(`NCM padrão   : ${config.ncmPadrao} | CSOSN: ${config.csosnPadrao} | CRT: ${config.emitente.crt}`);
  console.log(`Saída local  : ${config.outputDir}`);
  console.log('');

  const cenarios = isSingleMode
    ? [
        {
          label: 'NF-e #1 (Interna — CFOP 5102)',
          numero: baseNumero + 1,
          uf: config.emitente.endereco.uf,
          cidade: config.emitente.endereco.cidade,
          cep: config.emitente.endereco.cep,
        },
      ]
    : [
        {
          label: 'NF-e #1 (Interna — CFOP 5102 — Teste Consulta)',
          numero: baseNumero + 1,
          uf: config.emitente.endereco.uf,
          cidade: config.emitente.endereco.cidade,
          cep: config.emitente.endereco.cep,
        },
        {
          label: `NF-e #2 (Interestadual ${config.emitente.endereco.uf}->${altDest.uf} — CFOP 6102 — Teste CC-e)`,
          numero: baseNumero + 2,
          uf: altDest.uf,
          cidade: altDest.cidade,
          cep: altDest.cep,
        },
        {
          label: 'NF-e #3 (Interna — CFOP 5102 — Teste Cancelamento)',
          numero: baseNumero + 3,
          uf: config.emitente.endereco.uf,
          cidade: config.emitente.endereco.cidade,
          cep: config.emitente.endereco.cep,
        },
      ];

  const emitidas: Array<{ label: string; chave44: string; protocolo: string; pdfPath: string }> = [];

  for (const cenario of cenarios) {
    console.log(`▶ Emitindo ${cenario.label}...`);
    const payload = buildMinimumTestPayload({
      numero: cenario.numero,
      destinatarioDocumento: destDoc,
      destUf: cenario.uf,
      destCidade: cenario.cidade,
      destCep: cenario.cep,
      ncmPadrao: config.ncmPadrao,
    });

    const resultado = await emitirNFe(payload);
    const { xmlPath, pdfPath, pdfBytes } = saveTestArtifacts(
      config.outputDir,
      resultado.chave44,
      resultado.xml,
      resultado.danfePdfBase64
    );

    console.log(`  Status    : Autorizado uso da NF-e`);
    console.log(`  Chave 44  : ${resultado.chave44}`);
    console.log(`  Protocolo : ${resultado.protocolo}`);
    console.log(`  XML       : ${xmlPath}`);
    console.log(`  DANFE PDF : ${pdfPath} (${pdfBytes} bytes)`);
    console.log('');

    emitidas.push({
      label: cenario.label,
      chave44: resultado.chave44,
      protocolo: resultado.protocolo,
      pdfPath,
    });
  }

  if (!isSingleMode && emitidas.length === 3) {
    // 1. Consulta por chave na nota #1
    console.log(`▶ Consultando NF-e #1 (${emitidas[0].chave44})...`);
    const status = await consultarNFe(emitidas[0].chave44);
    console.log(`  cStat     : ${status.cStat}`);
    console.log(`  xMotivo   : ${status.xMotivo}`);
    console.log(`  Protocolo : ${status.protocolo ?? '-'}`);
    console.log(`  Autorizada: ${status.autorizado ? 'SIM' : 'NÃO'}`);
    console.log('');

    // 2. Carta de Correção (CC-e) na nota #2
    console.log(`▶ Registrando Carta de Correção (CC-e) na NF-e #2 (${emitidas[1].chave44})...`);
    const cce = await cartaCorrecao(
      emitidas[1].chave44,
      'Correcao de informacoes complementares em ambiente de homologacao SAGAS.MODA (teste Fase 1).'
    );
    console.log(`  Protocolo CC-e: ${cce.protocolo}`);
    console.log('');

    // 3. Cancelamento na nota #3
    console.log(`▶ Cancelando NF-e #3 (${emitidas[2].chave44})...`);
    const canc = await cancelarNFe(
      emitidas[2].chave44,
      'Cancelamento de teste em ambiente de homologacao SAGAS.MODA validacao Fase 1.'
    );
    console.log(`  Protocolo Cancelamento: ${canc.protocolo}`);
    console.log('');
  }

  console.log('===================================================================');
  console.log('  RESUMO DA HOMOLOGAÇÃO');
  console.log('===================================================================');
  for (const item of emitidas) {
    console.log(`  - ${item.label}`);
    console.log(`    chave44=${item.chave44} | protocolo=${item.protocolo}`);
    console.log(`    DANFE=${item.pdfPath}`);
  }
  console.log('===================================================================');
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error('\n❌ Falha no teste de homologação NF-e:');
  console.error(`   ${message}\n`);
  process.exit(1);
});
